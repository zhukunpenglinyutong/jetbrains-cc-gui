export const scenarios = {
  replies: ['shortcut', 'stream', 'files', 'usage'],
  sessions: ['title', 'confirm', 'restore', 'repo'],
  alerts: ['ask', 'askSound', 'done', 'doneSound', 'focus', 'quiet'],
  time: ['permission', 'history'],
  tools: ['selectionToolbar', 'diff', 'expand', 'tools', 'batch', 'commit', 'status'],
  markdown: ['review', 'draft', 'orphan', 'keep', 'reviewKey'],
  appearance: ['wall'],
  model: ['context', 'thinking', 'ultra', 'sandbox', 'fast'],
  cli: ['updates', 'visible', 'dsh', 'idle'],
  mcp: ['mcp'],
  skills: ['skill'],
  hooks: ['hook'],
  other: ['suggest'],
  pets: ['pet', 'dot', 'bubble', 'background', 'remove'],
  permissions: ['scope'],
  promptEnhancer: ['enhance'],
  providers: ['plaintext'],
} as const;

export type Scenario = keyof typeof scenarios;
export type PreviewId = typeof scenarios[Scenario][number];
export type PreviewRequest = {
  id: PreviewId;
  seconds?: number;
  modified?: boolean;
};

export const channelPairs = [
  ['ask', 'askSound'], ['done', 'doneSound'], ['focus', 'quiet'],
] as const;

export const withHint = new Set<PreviewId>([
  'files', 'title', 'repo', 'permission', 'history', 'review', 'orphan', 'keep',
  'selectionToolbar', 'expand', 'commit', 'updates', 'remove', 'sandbox', 'ultra', 'context', 'mcp',
]);

export const warnings = new Set<PreviewId>([
  'title', 'files', 'orphan', 'keep', 'remove', 'commit', 'scope', 'plaintext', 'enhance', 'fast', 'mcp', 'hook',
]);
