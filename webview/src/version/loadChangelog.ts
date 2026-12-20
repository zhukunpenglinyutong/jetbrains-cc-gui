import manifest from 'virtual:changelog-pages';
import type { ChangelogEntry } from './changelog';

type Content = ChangelogEntry['content'];
export type ChangelogPage = Omit<ChangelogEntry, 'content'> & {
  content: Content | (() => Promise<Content>);
};

async function readGroup(url: string, count: number): Promise<Content[]> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Changelog read failed (${response.status})`);
  const notes = await response.json();
  if (!Array.isArray(notes) || notes.length !== count
    || notes.some(note => typeof note?.zh !== 'string' || typeof note?.en !== 'string')) {
    throw new Error('Invalid changelog data');
  }
  return notes;
}

export const changelogPages: ChangelogPage[] = manifest.latest ? [manifest.latest] : [];
for (const { url, entries } of manifest.groups) {
  // Share both pending and completed reads, but allow a failed read to be retried.
  let pending: Promise<Content[]> | undefined;
  entries.forEach((entry, index) => {
    changelogPages.push({
      ...entry,
      content: async () => {
        pending ??= readGroup(url, entries.length).catch(error => {
          pending = undefined;
          throw error;
        });
        return (await pending)[index];
      },
    });
  });
}
