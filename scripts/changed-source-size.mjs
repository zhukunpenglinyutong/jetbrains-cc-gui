// Run from the repository root: node scripts/changed-source-size.mjs <base> [head]
import { execFileSync } from 'node:child_process';

function git(...args) {
  return execFileSync('git', args, {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
  });
}

function resolveCommit(ref) {
  if (!ref) return null;
  try {
    return git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}').trim();
  } catch {
    return null;
  }
}

function productionSource(path) {
  return /^(src\/main\/java\/|webview\/src\/|ai-bridge\/)/.test(path)
    && /\.(java|[cm]?[jt]sx?|css|less)$/.test(path)
    && !/\/(tests?|testing|__tests__|__mocks__|fixtures|e2e|scripts|generated|node_modules|vendor|third[-_]party|dist|build)\//i.test(path)
    && !/\.(test|spec|generated|min|fixture)\./i.test(path)
    && !path.startsWith('webview/src/version/');
}

function lines(blob) {
  const text = git('cat-file', 'blob', blob);
  if (text.includes('\0')) return null;
  let count = text.length && !text.endsWith('\n') ? 1 : 0;
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') count++;
  return count;
}

function needsReview(before, after) {
  // Treat 50 net new lines in an already large file as significant growth.
  return (before <= 500 && after > 500) || (before <= 800 && after > 800)
    || (before > 500 && after - before >= 50);
}

function report(base, head) {
  // Read committed blobs only. NUL delimiters preserve spaces and unusual names.
  const fields = git('diff', '--raw', '-z', '--no-abbrev', '--no-ext-diff', '--no-textconv',
    '--find-renames', '--diff-filter=AMR', base, head, '--').split('\0');
  const reminders = [];
  for (let i = 0; i < fields.length - 1;) {
    const [, mode, oldBlob, newBlob, status] = fields[i++].split(' ');
    if (status.startsWith('R')) i++; // Skip the old path, keep the original blob.
    const path = fields[i++];
    if (!mode.startsWith('100') || oldBlob === newBlob || !productionSource(path)) continue;
    const after = lines(newBlob);
    if (after === null || after <= 500) continue;
    const before = status === 'A' ? 0 : lines(oldBlob);
    if (before === null || !needsReview(before, after)) continue;
    const name = JSON.stringify(path).slice(1, -1);
    reminders.push('    ' + name + '  ' + before + ' -> ' + after + ' (+' + (after - before) + ')');
  }
  return reminders.join('\n') || 'No size reminders.';
}

const base = resolveCommit(process.argv[2]);
const head = resolveCommit(process.argv[3] ?? 'HEAD');
console.log('### Changed production source sizes\n');
console.log(base && head ? report(base, head) : 'Skipped because the base or head commit is unavailable.');
