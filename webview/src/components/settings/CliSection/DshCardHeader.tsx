import { useTranslation } from 'react-i18next';
import { CliCardMeta } from './CliCardMeta';
import type { CliMetaExpandState } from './useCliMetaOverflow';
import styles from './style.module.less';
import type { DshStatusPayload } from './dshTypes';

interface DshCardHeaderProps {
  nested: boolean;
  status: DshStatusPayload | null;
  meta: string;
  fullTooltip: string;
  disclosure: CliMetaExpandState;
}

/** Icon, name, version badge, and meta line of the DSH host connection card. */
const DshCardHeader = ({
  nested,
  status,
  meta,
  fullTooltip,
  disclosure,
}: DshCardHeaderProps) => {
  const { t } = useTranslation();
  const title = t(nested ? 'settings.cli.dsh.cardTitle' : 'settings.cli.dsh.groupTitle');

  return (
    <div className={styles.cliMain}>
      {/* Nested under the DSH row, the label lines up with the tool name instead of repeating an icon. */}
      {nested ? null : (
        <div className={styles.cliIcon}>
          <span className="codicon codicon-server-process" aria-hidden="true" />
        </div>
      )}
      <span className={styles.cliName} title={title}>
        {title}
      </span>
      {!nested && status?.version ? (
        <span className={styles.versionBadge} title={`v${status.version}`}>v{status.version}</span>
      ) : null}
      <CliCardMeta
        label={title}
        meta={meta}
        fullTooltip={fullTooltip}
        disclosure={disclosure}
      />
    </div>
  );
};

export default DshCardHeader;
