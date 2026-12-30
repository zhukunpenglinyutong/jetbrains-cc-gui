import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { buildCliSpawnEnv, resolveCliSpawn, resolvePiCliPath } from '../ai-bridge/utils/cli-path.js';

const [model, option, ...extra] = process.argv.slice(2);
if (!model?.trim() || model.startsWith('-') || (option && option !== '--raw') || extra.length) {
  console.error('Specify a model followed by the optional --raw flag.');
  process.exit(2);
}
export const raw = option === '--raw';

export function startPi(extraArgs) {
  const bin = resolvePiCliPath();
  const args = ['--mode', 'rpc', '--model', model, '--thinking', 'off', ...extraArgs];
  const invocation = resolveCliSpawn(bin, args, {
    cwd: process.cwd(),
    env: { ...buildCliSpawnEnv(bin, homedir()), PI_OFFLINE: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return spawn(invocation.file, invocation.args, invocation.options);
}

export function report(timeline) {
  const events = timeline.map(({ at, event, type, role, success, aborted }) =>
    ({ at, event: event || type, role, success, aborted }));
  console.log(JSON.stringify(events, null, 2));
}
