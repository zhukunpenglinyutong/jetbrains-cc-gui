import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function installFakePi(directory) {
  const peer = fileURLToPath(new URL('./fake-pi-rpc-peer.mjs', import.meta.url));
  const windows = process.platform === 'win32';
  const cli = join(directory, windows ? 'fake-pi.cmd' : 'fake-pi.sh');
  const command = '"' + process.execPath + '" "' + peer + '"';
  writeFileSync(cli, windows ? '@echo off\r\n' + command + ' %*\r\n'
    : '#!/bin/sh\nexec ' + command + ' "$@"\n', { mode: 0o755 });
  return cli;
}
