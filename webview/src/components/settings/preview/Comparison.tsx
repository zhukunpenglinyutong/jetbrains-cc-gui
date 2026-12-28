import { lazy, Suspense, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChatDemo, CommitDemo, type SceneProps } from './ChatDemo';
import { ReplayLead } from './ReplayLead';
import { ActivityDemo } from './ActivityDemo';
import { AlertDemo } from './AlertDemo';
import { IntegrationDemo } from './IntegrationDemo';
import { Chat, Icon, Line, MockWindow } from './MockWindow';
import type { PreviewId } from './catalog';

const SoundDemo = lazy(() => import('./SoundDemo'));

type Outcome = 'cancelled' | 'created' | 'kept' | 'deleted' | 'generated' | '';

function Decision({ id, on, outcome, decide }: SceneProps & { outcome: Outcome; decide: (value: Outcome) => void }) {
  const { t } = useTranslation('translation', { keyPrefix: 'preview' });
  const remove = id === 'remove';
  if (on && (outcome === 'cancelled' || outcome === 'kept')) {
    return remove ? <MockWindow icon="paw" title={t('local')}><Line icon="cat">{t('cat')}</Line></MockWindow>
      : <Chat><div className="sp-msg">{t('intro')}</div></Chat>;
  }
  return <>
    {!remove && <Line icon="message-square" detail={'＋ ' + t('new')}>{t('shortTitle')}</Line>}
    {on && !outcome
      ? <MockWindow icon="circle-help" title={t(remove ? 'deleteAsk' : 'new')}>
        <p>{t(remove ? 'deleteExplain' : 'newAsk')}</p>
        <div className="sp-flex sp-border">
          <button className="sp-outline" onClick={() => decide(remove ? 'kept' : 'cancelled')}>{t('cancel')}</button>
          <button className="sp-generate" onClick={() => decide(remove ? 'deleted' : 'created')}>{t(remove ? 'delete' : 'create')}</button>
        </div>
      </MockWindow>
      : remove ? <MockWindow icon="paw" title={t('local')}>
        <div className="sp-change"><span aria-hidden className="sp-old">{t('cat')}</span><span className="sp-new">{t('removed')}</span></div>
      </MockWindow> : <Chat>{t('emptyChat')}</Chat>}
  </>;
}

function Scene(props: SceneProps) {
  switch (props.id) {
    case 'review': case 'draft': case 'keep': case 'orphan':
    case 'selectionToolbar': case 'batch': case 'expand': case 'tools': case 'diff':
      return <ActivityDemo {...props} />;
    case 'ask': case 'done': case 'focus': case 'askSound': case 'doneSound': case 'quiet':
      return <AlertDemo {...props} />;
    case 'stream': case 'files': case 'usage': case 'title': case 'restore': case 'repo':
    case 'status': case 'wall': case 'suggest': case 'enhance':
      return <ChatDemo {...props} />;
    default: return <IntegrationDemo {...props} />;
  }
}

export function Comparison({ id }: { id: PreviewId }) {
  const { t } = useTranslation('translation', { keyPrefix: 'preview' });
  const [enabled, setEnabled] = useState(true);
  const [revision, setRevision] = useState(0);
  const [lead, setLead] = useState(false);
  const [draft, setDraft] = useState('');
  const [outcome, setOutcome] = useState<Outcome>('');
  const replay = useRef<HTMLButtonElement>(null);
  const action = t(id === 'commit' ? 'reset' : 'replay');
  const sound = id === 'askSound' || id === 'doneSound' || id === 'quiet';

  function restart(on: boolean, replaying = false) {
    setLead(replaying && id !== 'commit' && !window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    setOutcome('');
    setEnabled(on);
    setRevision(value => value + 1);
  }

  return <>
    <div className="sp-flex sp-controls">
      <div className="sp-tabs" role="group" aria-label={t('state')}>
        {[false, true].map(on => <button key={String(on)} aria-pressed={enabled === on}
          onClick={() => restart(on)}>{t(on ? 'on' : 'off')}</button>)}
      </div>
      <button ref={replay} type="button" title={action + ' (R)'} data-replay="" aria-keyshortcuts="R"
        onClick={() => { setDraft(''); restart(enabled, true); }}>
        <Icon name="rotate-ccw" />{action}
      </button>
    </div>
    {/* Both examples share a grid cell. The hidden example reserves the larger height
        at every width, including after font or locale changes, without DOM measurement. */}
    <div className="sp-comparison" key={revision}>
      {[false, true].map(on => <div key={String(on)} inert={enabled !== on} aria-hidden={enabled !== on}>
        <div className="sp-stage">
          {lead && enabled === on && <div aria-hidden className="sp-lead"><ReplayLead id={id} /></div>}
          <div className="sp-scene">
            {id === 'commit'
              ? <CommitDemo on={on} draft={draft} change={setDraft} generated={() => setOutcome('generated')} />
              : id === 'confirm' || id === 'remove'
                ? <Decision id={id} on={on} outcome={outcome} decide={value => {
                    setOutcome(value);
                    replay.current?.focus({ preventScroll: true });
                  }} />
                : <Scene id={id} on={on} />}
          </div>
        </div>
        <p role="status">{t(on && outcome ? outcome : id + (on ? '.on' : '.off'))}</p>
      </div>)}
    </div>
    {sound && <Suspense fallback={<div className="sp-sound-loading" />}><SoundDemo /></Suspense>}
  </>;
}
