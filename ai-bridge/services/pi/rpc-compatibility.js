import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { buildCliSpawnEnv, resolveCliSpawn, resolvePiCliPath } from '../../utils/cli-path.js';

const execute = promisify(execFile);

export async function supportsPiRpc(cwd) {
  const bin = resolvePiCliPath();
  const env = buildCliSpawnEnv(bin, process.env.HOME || process.env.USERPROFILE || homedir());
  const invocation = resolveCliSpawn(bin, ['--version'], {
    cwd, env, windowsHide: true, timeout: 5000, maxBuffer: 16384,
  });
  try {
    const { stdout } = await execute(invocation.file, invocation.args, invocation.options);
    const match = /(?:^|\s)v?1\.(\d+)\.\d+(?:\s|$)/m.exec(stdout);
    return Boolean(match && Number(match[1]) >= 10);
  } catch {
    return false;
  }
}
