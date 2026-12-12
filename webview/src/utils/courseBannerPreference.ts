import { createCollapsePreference } from './collapsePreference';

export const COURSE_BANNER_DISMISSED_KEY = 'courseBannerDismissed';

/** Set once the user hides the course banner on the providers page; never re-shown. */
export const courseBannerDismissedPreference = createCollapsePreference(
  COURSE_BANNER_DISMISSED_KEY,
  'course-banner-dismissed-changed',
);
