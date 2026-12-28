import { stat } from 'node:fs/promises';

async function mayExist(path, statFile) {
  try {
    await statFile(path);
    return true;
  } catch (error) {
    // Permission or temporary I/O failures do not prove the session was removed.
    return error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR';
  }
}

/** Native thread/list can retain database rows after their rollout was deleted on disk. */
export async function filterAvailableCodexThreads(threads, { statFile = stat } = {}) {
  const available = [];
  for (let offset = 0; offset < threads.length; offset += 32) {
    const batch = threads.slice(offset, offset + 32);
    const exists = await Promise.all(batch.map(async thread => {
      // Ephemeral threads and older servers without a path have no file to check.
      if (thread?.ephemeral === true || typeof thread?.path !== 'string' || !thread.path) return true;
      if (await mayExist(thread.path, statFile)) return true;
      // Codex can compress a rollout while thread/list still reports its original .jsonl path.
      return thread.path.endsWith('.jsonl') && mayExist(thread.path + '.zst', statFile);
    }));
    available.push(...batch.filter((_, index) => exists[index]));
  }
  return available;
}
