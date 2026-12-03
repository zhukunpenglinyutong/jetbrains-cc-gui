import { ProviderModelIcon } from '../../shared/ProviderModelIcon';
import type { CliToolDefinition } from '../../../types/cliTool';
import { CliCardMeta } from './CliCardMeta';
import type { CliMetaExpandState } from './useCliMetaOverflow';
import styles from './style.module.less';

interface CliToolMainProps {
  tool: CliToolDefinition;
  nested: boolean;
  installed: boolean;
  version?: string;
  name: string;
  meta: string;
  metaTitle: string;
  disclosure: CliMetaExpandState;
}

/** Icon, name, badges, and meta line of a CLI tool card. */
const CliToolMain = ({
  tool,
  nested,
  installed,
  version,
  name,
  meta,
  metaTitle,
  disclosure,
}: CliToolMainProps) => (
  <div className={styles.cliMain}>
    <div className={styles.cliIcon}>
      {nested ? (
        <span className="codicon codicon-terminal" aria-hidden="true" />
      ) : (
        <ProviderModelIcon providerId={tool.id} size={16} colored />
      )}
    </div>

    <span className={styles.cliName} title={name}>{name}</span>
    {installed && version ? (
      <span className={styles.versionBadge} title={`v${version}`}>v{version}</span>
    ) : null}
    {!installed ? (
      <span className={styles.binaryChip} title={tool.binaryName}>{tool.binaryName}</span>
    ) : null}
    <CliCardMeta
      label={name}
      meta={meta}
      fullTooltip={metaTitle}
      disclosure={disclosure}
    />
  </div>
);

export default CliToolMain;
