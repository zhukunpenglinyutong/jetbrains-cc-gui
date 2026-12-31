import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { SceneProps } from './ChatDemo';
import { Editor, Icon, Line, MockWindow } from './MockWindow';

function Disclosure({ open, title, children }: { open: boolean; title: string; children: ReactNode }) {
  const [expanded, setExpanded] = useState(open);
  return <div>
    <button type="button" className="sp-disclosure" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      <Icon name={expanded ? 'chevron-down' : 'chevron-right'} />{title}
    </button>
    {expanded && <div className="sp-arrive">{children}</div>}
  </div>;
}

export function ActivityDemo({ id, on }: SceneProps) {
  const { t } = useTranslation('translation', { keyPrefix: 'preview' });
  switch (id) {
    case 'selectionToolbar': return <MockWindow title="auth.ts" icon="file-code">
      <Editor selected />
      {on && <div className="sp-selection-toolbar sp-arrive">
        <span>{t('selectionToolbar.send')}</span>
        <span>{t('selectionToolbar.ask')}</span>
      </div>}
    </MockWindow>;
    case 'diff': return <MockWindow title={t('changed')} icon="file-diff" variant="sp-inset">
      <Disclosure open={on} title="auth.ts    +1  −1">
        <div className="sp-code"><p className="sp-red">− return null</p><p className="sp-green">+ return session.user</p></div>
      </Disclosure>
    </MockWindow>;
    case 'expand': return <MockWindow title={t('records')} icon="list-tree" variant="sp-inset">
      <Disclosure open={on} title={t('read')}><div className="sp-code">src/auth.ts</div></Disclosure>
      <Disclosure open title={t('run')}><div className="sp-code">npm test</div></Disclosure>
    </MockWindow>;
    case 'tools': return <MockWindow title={t('records')} icon="square-terminal" variant="sp-inset">
      <Disclosure open={!on} title={t('ran')}><div className="sp-code">$ npm run build<br />$ npm test</div></Disclosure>
    </MockWindow>;
    case 'batch': return <MockWindow title={t('records')} icon="pencil-line" variant="sp-inset">
      <Disclosure open={!on} title={t('edited') + '  +12  −4'}>
        <Line icon="file-text" detail="+10 −2">auth.ts</Line><Line icon="file-text" detail="+2 −2">login.ts</Line>
      </Disclosure>
    </MockWindow>;
    case 'review': return <MockWindow title="README.md" icon="file-text">
      <strong>{t('deploy')}</strong>
      <p><span className="sp-highlight">{t('install')}</span>{t('test')}</p>
      {on && <Line icon="message-square-plus" highlight>{t('add')}</Line>}
    </MockWindow>;
    case 'draft': return <>
      <MockWindow title="README.md" icon="file-text"><div className="sp-quote">{t('comment')}</div></MockWindow>
      <MockWindow title={t('chatDraft')} icon="square-pen">
        {on ? <Line icon="message-square" highlight>README.md · {t('comment')}</Line> : <small>{t('input')}</small>}
      </MockWindow>
    </>;
    case 'keep': case 'orphan': {
      const keep = id === 'keep';
      return <>
        <Line icon={keep ? 'sync' : 'trash'}>{t(keep ? 'reopened' : 'lost')}</Line>
        <MockWindow title="README.md" icon="file-text">
          {keep === on ? <><div className="sp-quote">{t('comment')}</div>
            <small>{t(keep ? 'snapshot' : 'detached')}</small></> : <small>{t('noComment')}</small>}
        </MockWindow>
      </>;
    }
  }
}
