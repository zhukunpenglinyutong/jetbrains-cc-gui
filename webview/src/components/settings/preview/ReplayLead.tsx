import { useTranslation } from 'react-i18next';
import type { PreviewId } from './catalog';
import { Chat, Editor, Icon, Line, MockWindow } from './MockWindow';

// Replaying shows what triggered the change before revealing the result.
// Comparing states skips this step so that a quick switch is immediate.
export function ReplayLead({ id }: { id: PreviewId }) {
  const { t } = useTranslation('translation', { keyPrefix: 'preview' });
  switch (id) {
    case 'stream': case 'title': case 'usage': case 'confirm': case 'restore':
    case 'enhance': case 'thinking': case 'ultra':
      return <Chat><div className="sp-msg">{t(id === 'stream' ? 'question' : id === 'thinking' ? 'thinkQ'
        : id === 'ultra' ? 'refactor' : id === 'enhance' ? 'sampleText' : 'intro')}</div></Chat>;
    case 'repo': return <MockWindow title="demo / shop-dev" icon="git-branch">
      <Line icon="message-square">{t('shortTitle')}</Line>
    </MockWindow>;
    case 'ask': case 'askSound': case 'done': case 'doneSound': case 'focus': case 'quiet':
      return <MockWindow icon="square-terminal" title="CC GUI">
        <div className="sp-code">$ npm test<br />{t('progress')}</div>
      </MockWindow>;
    case 'selectionToolbar': case 'diff': case 'files': case 'status': case 'batch':
    case 'pet': case 'dot': case 'bubble': case 'background':
      return <MockWindow icon="file-code" title="auth.ts">
        {id === 'diff' ? <div className="sp-code">return null</div> : <Editor />}
      </MockWindow>;
    case 'tools': case 'expand': return <MockWindow icon="square-terminal" title={t('run')}>
      <div className="sp-code">npm run build<br />npm test</div>
    </MockWindow>;
    case 'review': case 'draft': case 'keep': case 'orphan': return <MockWindow icon="file-text" title="README.md">
      <strong>{t('install')}</strong>
      {(id === 'keep' || id === 'orphan') && <div className="sp-quote">{t('comment')}</div>}
    </MockWindow>;
    case 'remove': return <MockWindow icon="paw" title={t('local')}><Line icon="cat">{t('cat')}</Line></MockWindow>;
    case 'context': return <Line icon="book-open">{t('defaultContext')}</Line>;
    case 'fast': return <Line icon="zap">Codex</Line>;
    case 'updates': return <Line icon="cloud-download">{t('recheck')}</Line>;
    case 'visible': return <Line icon="square-terminal">Claude Code</Line>;
    case 'skill': return <Line icon="book-open">review / SKILL.md</Line>;
    case 'hook': return <Line icon="zap">PreToolUse · Bash</Line>;
    case 'mcp': return <Line icon="server">docs</Line>;
    case 'dsh': return <Line icon="power">{t('manual')}</Line>;
    case 'idle': case 'sandbox': return <Line icon="square-terminal">Gemini CLI</Line>;
    case 'suggest': return <Line icon="text-cursor-input">{t('input')}</Line>;
    case 'wall': return <div className="sp-wall sp-flex sp-inside"><Icon name="image" />{t('wall.name')}</div>;
    case 'plaintext': return <Line icon="file-text">providers.json</Line>;
  }
}
