import { createHash } from 'node:crypto';
import type { Plugin } from 'vite';
import { CHANGELOG_DATA } from '../src/version/changelog';

// Keep the latest release available without a round trip, including on Remote JCEF.
// Adjacent history pages share one asset. JSON reads can be retried after an I/O
// failure, unlike a failed dynamic import cached by Chromium for the tab's lifetime.
const GROUP_SIZE = 5;
const moduleId = 'virtual:changelog-pages';
const [latest, ...history] = CHANGELOG_DATA;

export const historyGroups = Array.from({ length: Math.ceil(history.length / GROUP_SIZE) }, (_, i) => {
  const group = history.slice(i * GROUP_SIZE, (i + 1) * GROUP_SIZE);
  const source = JSON.stringify(group.map(({ content }) => content));
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);
  return {
    name: `changelog-history-${hash}.json`,
    entries: group.map(({ version, date }) => ({ version, date })),
    source,
  };
});

export function changelogPages(): Plugin {
  let assetBase: string | undefined;
  return {
    name: 'changelog-pages',
    configResolved(config) {
      if (config.command === 'build') assetBase = config.base;
    },
    configureServer(server) {
      for (const { name, source } of historyGroups) {
        server.middlewares.use('/assets/' + name, (_request, response) => {
          response.setHeader('Content-Type', 'application/json');
          response.end(source);
        });
      }
    },
    resolveId(id) {
      if (id === moduleId) return '\0' + id;
    },
    load(id) {
      if (id !== '\0' + moduleId) return;
      const groups = historyGroups.map(({ name, source, entries }) => {
        const fileName = 'assets/' + name;
        if (assetBase) this.emitFile({ type: 'asset', fileName, source });
        return { url: (assetBase ?? '/') + fileName, entries };
      });
      return `export default ${JSON.stringify({ latest, groups })};`;
    },
  };
}
