import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { CliMetaExpandState } from './useCliMetaOverflow';
import styles from './style.module.less';

interface CliCardMetaProps {
  label: string;
  meta: string;
  fullTooltip: string;
  disclosure: CliMetaExpandState;
}

/**
 * Single-line CLI metadata text that turns into an accessible disclosure
 * trigger whenever the description overflows, is hidden on narrow panels,
 * or has additional details to inspect.
 */
export const CliCardMeta = ({
  label,
  meta,
  fullTooltip,
  disclosure: { expanded, canExpand, detailsId, metaRef, toggleExpanded, setTriggerFocused },
}: CliCardMetaProps) => {
  const { t } = useTranslation();

  if (!canExpand) {
    return (
      <span className={styles.cliMeta} title={fullTooltip}>
        <span ref={metaRef} className={styles.cliMetaText}>{meta}</span>
      </span>
    );
  }

  const expandLabel = t('common.expand', { defaultValue: 'Expand' });
  const collapseLabel = t('common.collapse', { defaultValue: 'Collapse' });

  return (
    <button
      type="button"
      className={`${styles.cliMeta} ${styles.cliMetaButton}`}
      onClick={toggleExpanded}
      onFocus={() => setTriggerFocused(true)}
      onBlur={() => setTriggerFocused(false)}
      aria-expanded={expanded}
      aria-controls={detailsId}
      aria-label={`${expanded ? collapseLabel : expandLabel}: ${label}`}
      title={expanded ? collapseLabel : fullTooltip}
    >
      {expanded ? null : (
        <span ref={metaRef} className={styles.cliMetaText}>
          {meta}
        </span>
      )}
      <span
        className={`codicon ${expanded ? 'codicon-chevron-up' : 'codicon-chevron-down'} ${styles.cliMetaChevron}`}
        aria-hidden="true"
      />
    </button>
  );
};

interface CliCardDetailsProps {
  id: string;
  expanded: boolean;
  description: string;
  path?: string;
  children?: ReactNode;
}

/** Full-width wrapped description, optional binary path and extra content shown when expanded. */
export const CliCardDetails = ({ id, expanded, description, path, children }: CliCardDetailsProps) => (
  <div id={id} className={styles.cliDetails} hidden={!expanded}>
    {expanded ? (
      <>
        <p className={styles.cliDetailsText}>{description}</p>
        {path ? <code className={`${styles.cliDetailsPath} code-font-surface`}>{path}</code> : null}
        {children}
      </>
    ) : null}
  </div>
);
