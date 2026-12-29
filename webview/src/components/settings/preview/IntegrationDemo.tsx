import { useTranslation } from 'react-i18next';
import { Chat, Editor, Icon, Line, MockWindow } from './MockWindow';
import type { SceneProps } from './ChatDemo';

export function IntegrationDemo({ id, on }: SceneProps) {
  const { t } = useTranslation('translation', { keyPrefix: 'preview' });
  switch (id) {
    case 'context': return <MockWindow icon="book-open" title={t('available')}>
      <strong>{on ? '1M' : '200K'} tokens</strong>
      <div className="sp-scale"><i style={{ width: on ? '100%' : '20%' }} /></div>
      <small>{t('defaultContext')}</small>
    </MockWindow>;
    case 'thinking': return <Chat><div className="sp-msg">{t('thinkQ')}</div>
      {on && <Line icon="brain" highlight>{t('thinkingNow')}</Line>}
      <p className="sp-arrive sp-delay">{t('thinkA')}</p>
    </Chat>;
    case 'ultra': return <MockWindow icon="git-fork" title={t('refactor')} variant="sp-inset">
      {on ? <><Line icon="code" highlight>{t('task1')}</Line>
        <Line icon="clipboard-check" highlight>{t('task2')}</Line></> : <Line icon="message-square">{t('regular')}</Line>}
    </MockWindow>;
    case 'sandbox': return <MockWindow icon="square-terminal" title="Gemini CLI">
      <div className="sp-code">$ gemini{on && <b className="sp-arrive"> --sandbox</b>}</div>
    </MockWindow>;
    case 'idle': return <MockWindow icon="timer" title="Gemini CLI">
      <div className="sp-code">$ gemini …</div>
      <Line icon={on ? 'x' : 'timer'} highlight>{t(on ? 'stopped' : 'waiting')}</Line>
    </MockWindow>;
    case 'fast': return <MockWindow icon="zap" title="Codex" variant="sp-inset">
      <Line icon={on ? 'timer' : 'check'} highlight={!on}>Standard</Line>
      <Line icon={on ? 'check' : 'zap'} highlight={on}>Fast</Line>
    </MockWindow>;
    case 'updates': return <Chat>
      {on && <Line icon="cloud-download" detail={t('how')} highlight>{t('version')}</Line>}
      <p>{t('emptyChat')}</p>
    </Chat>;
    case 'visible': return <MockWindow icon="panels-top-left" title={t('switcher')} variant="sp-inset">
      <Line icon="square-terminal">Claude Code</Line>
      {on && <Line icon="square-terminal" highlight>Codex</Line>}
      <Line icon="square-terminal">Gemini CLI</Line>
    </MockWindow>;
    case 'dsh': return <MockWindow icon="power" title="DeepSeek Harness">
      <div className="sp-code">dsh web</div>
      <Line icon={on ? 'circle-check' : 'power'} highlight={on}>{t(on ? 'started' : 'manual')}</Line>
    </MockWindow>;
    case 'skill': return <MockWindow icon="book-open" title="Codex" variant="sp-inset">
      <div className="sp-code">$rev</div>
      {on ? <Line icon="file-text" highlight detail="SKILL.md">$review</Line>
        : <Line icon="x" detail={t('disabled')}>review</Line>}
    </MockWindow>;
    case 'hook': return <MockWindow icon="zap" title="PreToolUse · Bash">
      <div className="sp-code">$ npm test</div>
      {on ? <Line icon="shield-check" highlight>{t('hook.check')}</Line>
        : <Line icon="x" detail={t('disabled')}>PreToolUse</Line>}
    </MockWindow>;
    case 'mcp': return <MockWindow icon="server" title={t('groups.mcp')} variant="sp-inset">
      <Line icon="server" detail={t(on ? 'connected' : 'disabled')}>docs</Line>
      {on && <Line icon="book-open" detail={t('usable')} highlight>search_docs</Line>}
    </MockWindow>;
    case 'plaintext': return <MockWindow icon="shield-check" title="providers.json">
      {on ? <div className="sp-code sp-arrive">"apiKey": "DEMO-ONLY"</div> : <Line icon="triangle-alert">{t('blocked')}</Line>}
    </MockWindow>;
    case 'pet': case 'dot': case 'bubble': case 'background':
      return <MockWindow icon="file-code" title="auth.ts"><Editor />
        <div className="sp-pet">
          {(id === 'bubble' || id === 'background') && on &&
            <div className="sp-quote">{t(id === 'bubble' ? 'running' : 'backgroundDone')}</div>}
          {(id !== 'pet' || on) && <Icon name="cat" size={60} />}
          {id === 'dot' && on && <i className="sp-arrive" />}
        </div>
      </MockWindow>;
  }
}
