import { createCollapsePreference } from './collapsePreference';

export const TOOL_ACTIVITY_EXPANDED_KEY = 'toolActivityExpandedByDefault';

/**
 * When enabled, tool activity groups (commands, searches, reads, images) and
 * batch file edit groups start expanded, including in restored history, instead
 * of only the latest group staying open. The per-type collapse preferences and
 * manual group choices still take precedence.
 */
export const toolActivityExpandPreference = createCollapsePreference(
  TOOL_ACTIVITY_EXPANDED_KEY,
  'tool-activity-expanded-changed',
);
