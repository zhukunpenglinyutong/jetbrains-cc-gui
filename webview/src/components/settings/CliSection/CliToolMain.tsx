import { ProviderModelIcon } from '../../shared/ProviderModelIcon';
import type { CliToolDefinition } from '../../../types/cliTool';
import styles from './style.module.less';

interface CliToolMainProps {
  tool: CliToolDefinition;
  installed: boolean;
  version?: string;
  path?: string;
  name: string;
  description: string;
  expanded: boolean;
  detailsId: string;
  onToggle: () => void;
}

/** Row disclosure: icon, name, version or binary, and (on wide panels) the binary path. */
const CliToolMain = ({
  tool,
  installed,
  version,
  path,
  name,
  description,
  expanded,
  detailsId,
  onToggle,
}: CliToolMainProps) => (
  <button
    type="button"
    className={`${styles.cliMain} ${styles.cliToggle}`}
    onClick={onToggle}
    aria-expanded={expanded}
    aria-controls={detailsId}
    title={[name, description, path].filter(Boolean).join('\n')}
  >
    <span className={styles.cliIcon} aria-hidden="true">
      <ProviderModelIcon providerId={tool.id} size={16} colored />
    </span>
    <span className={styles.cliName}>{name}</span>
    {installed && version ? (
      <span className={styles.versionBadge} title={`v${version}`}>v{version}</span>
    ) : null}
    {!installed ? (
      <span className={styles.binaryChip} title={tool.binaryName}>{tool.binaryName}</span>
    ) : null}
    <span className={`codicon codicon-chevron-down ${styles.cliChevron}`} aria-hidden="true" />
    {path ? (
      <span className={`${styles.cliPath} code-font-surface`}>
        <bdi>{path}</bdi>
      </span>
    ) : null}
  </button>
);

export default CliToolMain;
