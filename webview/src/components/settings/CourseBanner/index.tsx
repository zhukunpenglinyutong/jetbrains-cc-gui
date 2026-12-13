import { useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import ConfirmDialog from '../../ConfirmDialog';
import { openBrowser } from '../../../utils/bridge';
import { courseBannerDismissedPreference as dismissedPref } from '../../../utils/courseBannerPreference';
import styles from './style.module.less';

const COURSE_URL = 'https://nengyongai.cn/';

interface CourseBannerProps {
  /** Sent as ?from=ccgui-<source> so the site can tell which placement gets clicks. */
  source: 'providers' | 'community';
  /** Only the providers page banner can be hidden; the community page keeps a permanent entry. */
  dismissible?: boolean;
}

/** Promotes the plugin author's course site (nengyongai.cn) in the settings pages. */
const CourseBanner = ({ source, dismissible = false }: CourseBannerProps) => {
  const { t, i18n } = useTranslation();
  const dismissed = useSyncExternalStore(dismissedPref.subscribe, dismissedPref.get);
  const [confirmOpen, setConfirmOpen] = useState(false);

  // The course is Chinese-only, so other locales never see it.
  if (!i18n.language?.startsWith('zh')) return null;
  if (dismissible && dismissed) return null;

  return (
    <div className={`${styles.banner} ${dismissible ? styles.dismissible : ''}`}>
      <div className={styles.icon} aria-hidden="true">
        <span className="codicon codicon-mortar-board" />
      </div>
      <div className={styles.text}>
        <div className={styles.title}>
          <span className={styles.titleText}>{t('settings.courseBanner.title')}</span>
          <span className={styles.tag}>{t('settings.courseBanner.fromAuthor')}</span>
        </div>
        <div className={styles.subtitle}>{t('settings.courseBanner.subtitle')}</div>
      </div>
      <button
        type="button"
        className={styles.cta}
        onClick={() => openBrowser(`${COURSE_URL}?from=ccgui-${source}`)}
      >
        {t('settings.courseBanner.cta')}
        <span className="codicon codicon-link-external" aria-hidden="true" />
      </button>
      {dismissible && (
        <button
          type="button"
          className={styles.close}
          onClick={() => setConfirmOpen(true)}
          title={t('settings.courseBanner.dismiss')}
          aria-label={t('settings.courseBanner.dismiss')}
        >
          <span className="codicon codicon-close" aria-hidden="true" />
        </button>
      )}
      <ConfirmDialog
        isOpen={confirmOpen}
        title={t('settings.courseBanner.confirmTitle')}
        message={t('settings.courseBanner.confirmMessage')}
        confirmText={t('settings.courseBanner.confirmOk')}
        cancelText={t('common.cancel')}
        onConfirm={() => {
          setConfirmOpen(false);
          dismissedPref.set(true);
        }}
        onCancel={() => setConfirmOpen(false)}
      >
        <div className={styles.confirmHint}>
          <span className="codicon codicon-comment-discussion" aria-hidden="true" />
          <span>{t('settings.courseBanner.confirmHint')}</span>
        </div>
      </ConfirmDialog>
    </div>
  );
};

export default CourseBanner;
