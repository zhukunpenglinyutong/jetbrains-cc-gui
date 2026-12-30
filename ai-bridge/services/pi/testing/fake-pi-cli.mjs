import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function installFakePi(directory) {
  const peer = fileURLToPath(new URL('./fake-pi-rpc-peer.mjs', import.meta.url));
  const windows = process.platform === 'win32';
  const cli = join(directory, windows ? 'fake-pi.cmd' : 'fake-pi.sh');
  if (windows) {
    // Use the npm shim shape so cancellation exercises the direct RPC process handle.
    writeFileSync(join(directory, 'peer.mjs'), 'import ' + JSON.stringify(new URL('./fake-pi-rpc-peer.mjs', import.meta.url).href) + ';');
    writeFileSync(cli, '@echo off\r\nSET "_prog=node"\r\n"%_prog%" "%~dp0\\peer.mjs" %*\r\n');
  } else {
    writeFileSync(cli, '#!/bin/sh\nexec "' + process.execPath + '" "' + peer + '" "$@"\n', { mode: 0o755 });
  }
  return cli;
}
