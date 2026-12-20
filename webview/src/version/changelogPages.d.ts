declare module 'virtual:changelog-pages' {
  type Entry = import('./changelog').ChangelogEntry;
  const manifest: {
    latest?: Entry;
    groups: { url: string; entries: Omit<Entry, 'content'>[] }[];
  };
  export default manifest;
}
