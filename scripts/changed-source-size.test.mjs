import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./changed-source-size.mjs', import.meta.url));

function repository(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'source size '));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  return {
    put(path, lines, text = path) {
      const file = join(cwd, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, Array.from({ length: lines }, (_, i) => text + i).join('\n'));
    },
    commit() {
      git('add', '-A');
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
        'commit', '--allow-empty', '--no-gpg-sign', '-qm', 'fixture');
      return git('rev-parse', 'HEAD');
    },
    report(base, ...head) {
      return execFileSync(process.execPath, [script, base, ...head], { cwd, encoding: 'utf8' });
    },
    git,
  };
}

test('reports additions, threshold crossings and growth with a final unterminated line', t => {
  const { put, commit, report } = repository(t);
  const sizes = [
    ['webview/src/a b.tsx', 0, 501],
    ['src/main/java/First.java', 500, 501],
    ['ai-bridge/services/second.js', 800, 801],
    ['webview/src/style.less', 900, 950],
  ];
  for (const [path, before] of sizes) if (before) put(path, before);
  const base = commit();
  for (const [path, , after] of sizes) put(path, after);
  const head = commit();
  const output = report(base, head);
  for (const [path, before, after] of sizes) {
    assert.ok(output.includes(path + '  ' + before + ' -> ' + after + ' (+' + (after - before) + ')'), output);
  }
});

test('ignores unchanged, shortened, deleted, moved, small and excluded sources', t => {
  const { put, commit, report, git } = repository(t);
  for (const name of ['existing', 'shorter', 'deleted', 'moved', 'small-growth']) put('webview/src/' + name + '.ts', 901);
  const base = commit();
  git('mv', 'webview/src/moved.ts', 'webview/src/moved file.ts');
  git('rm', 'webview/src/deleted.ts');
  put('webview/src/shorter.ts', 850);
  put('webview/src/small-growth.ts', 950);
  put('webview/src/exact.ts', 500);
  for (const path of [
    'src/test/java/LongTest.java', 'webview/src/a.test.tsx', 'webview/src/a.spec.ts',
    'webview/src/version/changelog.ts', 'webview/src/version/version.ts', 'webview/src/lib.generated.ts',
    'ai-bridge/services/testing/peer.mjs', 'ai-bridge/node_modules/dep/a.js', 'ai-bridge/vendor/lib.js',
    'src/main/resources/webview/app.js', 'webview/src/__tests__/helper.ts', 'webview/src/generated/api.ts',
  ]) put(path, 1000);
  commit();
  assert.match(report(base), /No size reminders/);
});

test('a renamed file keeps its previous size when it grows', t => {
  const { put, commit, report, git } = repository(t);
  put('ai-bridge/name.js', 795, 'line');
  const base = commit();
  git('mv', 'ai-bridge/name.js', 'ai-bridge/new name.js');
  put('ai-bridge/new name.js', 801, 'line');
  commit();
  assert.match(report(base), /new name.js  795 -> 801 \(\+6\)/);
});

test('missing base skips the report', t => {
  const { commit, report } = repository(t);
  commit();
  assert.match(report('no-such-base'), /Skipped/);
});
