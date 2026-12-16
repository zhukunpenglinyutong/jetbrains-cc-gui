import { spawn, spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { corpusDir as defaultCorpusDir, pinnedPackage } from '../contract.mjs';

const GROUND_TRUTH_REPAIR_KEY = 'claudeGroundTruthRepair_2026_05_v4';

const HOST_ENV_KEYS =['PATH', 'PATHEXT', 'SystemRoot', 'SystemDrive', 'windir', 'ComSpec'];

const CLOCK_PRELOAD = `"use strict";
const RealDate = Date;
const target = RealDate.parse(process.env.USAGE_CONTRACT_NOW);
if (Number.isFinite(target)) {
  const offset = target - RealDate.now();
  class ShiftedDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(RealDate.now() + offset);
      else super(...args);
    }
    static now() {
      return RealDate.now() + offset;
    }
  }
  globalThis.Date = ShiftedDate;
}
`;

export async function packageSpec() {
  return process.env.TOKENTRACKER_PACKAGE || pinnedPackage();
}

export function projectKeyFromRemote(remote) {
  const { pathname } = new URL(remote);
  return pathname.replace(/^\/+/, '').replace(/\.git$/, '');
}

const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.on('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function eventually(fn, { timeout, interval = 500 }) {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      return await fn();
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await sleep(interval);
    }
  }
}

async function listFiles(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await listFiles(full));
    else out.push(full);
  }
  return out;
}

async function materializeRoot(sourceDir, targetDir, { workspacePrefix, workspaceDir, now }) {
  await mkdir(targetDir, { recursive: true });
  await cp(sourceDir, targetDir, { recursive: true });
  for (const file of await listFiles(targetDir)) {
    if (!file.endsWith('.jsonl')) continue;
    const lines = (await readFile(file, 'utf8')).split('\n').map((line) => {
      if (!line.trim()) return line;
      const record = JSON.parse(line);
      if (typeof record.cwd === 'string' && record.cwd.startsWith(workspacePrefix)) {
        record.cwd = path.join(workspaceDir, ...record.cwd.slice(workspacePrefix.length).split('/'));
      }
      return JSON.stringify(record);
    });
    await writeFile(file, lines.join('\n'));
    await utimes(file, now, now);
  }
}

export function createTokentrackerBackend({ spec, timeoutMs = 180_000 }) {
  let workDir;
  let server;
  let base;
  let projects = {};
  let configFile;
  let extraClaudeRoots = [];

  const call = async ({ method, path: requestPath, query, headers, body }) => {
    const params = new URLSearchParams(query ?? {});
    const url = `${base}${requestPath}${params.size ? `?${params}` : ''}`;
    const response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
    return { status: response.status, body: parsed };
  };

  const writeScanRoots = async () => {
    await mkdir(path.dirname(configFile), { recursive: true });
    const current = JSON.parse(await readFile(configFile, 'utf8').catch(() => '{}'));
    await writeFile(configFile, JSON.stringify({ ...current, scanRoots: { claude: extraClaudeRoots } }, null, 2));
  };

  const sync = async (body = {}) => {
    const auth = await call({ method: 'GET', path: '/api/local-auth', query: {}, headers: {} });
    return call({
      method: 'POST',
      path: '/functions/tokentracker-local-sync',
      query: {},
      headers: { 'x-tokentracker-local-auth': auth.body?.token, 'content-type': 'application/json' },
      body,
    });
  };

  const fullRangeTotal = async (contract) => {
    const days = contract.ledger.map((entry) => entry.timestamp.slice(0, 10)).sort();
    const from = new Date(Date.parse(`${days[0]}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    const to = new Date(Date.parse(`${days[days.length - 1]}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    const { body } = await call({
      method: 'GET',
      path: '/functions/tokentracker-usage-summary',
      query: { from, to, tz: 'UTC', tz_offset_minutes: '0' },
      headers: {},
    });
    return Number(body?.totals?.total_tokens);
  };

  return {
    name: `tokentracker (${spec})`,
    spec,
    async start({ contract, corpusDir = defaultCorpusDir }) {
      if (!/^tokentracker-cli@[\w.-]+$/.test(spec)) throw new Error(`unexpected package spec: ${spec}`);
      workDir = await mkdtemp(path.join(os.tmpdir(), 'ccgui-usage-contract-'));
      const home = path.join(workDir, 'home');
      const tmp = path.join(workDir, 'tmp');
      const prefix = path.join(workDir, 'npm-global');
      const workspaceDir = path.join(workDir, 'workspace');
      await mkdir(tmp, { recursive: true });

      const install = spawnSync(`npm install -g --prefix "${prefix}" ${spec} --no-audit --no-fund`, {
        encoding: 'utf8', shell: true,
      });
      if (install.status !== 0) throw new Error(`npm install -g failed: ${install.stdout}${install.stderr}`);
      const globalRoot = process.platform === 'win32' ? path.join(prefix, 'node_modules') : path.join(prefix, 'lib', 'node_modules');

      for (const [name, project] of Object.entries(contract.corpus.projects)) {
        const gitDir = path.join(workspaceDir, name, '.git');
        await mkdir(gitDir, { recursive: true });
        await writeFile(path.join(gitDir, 'config'), `[remote "origin"]\n\turl = ${project.remote}\n`);
        projects[name] = projectKeyFromRemote(project.remote);
      }

      await mkdir(path.join(home, '.claude', 'projects'), { recursive: true });
      const trackerDir = path.join(home, '.tokentracker', 'tracker');
      configFile = path.join(trackerDir, 'config.json');

      const clockFile = path.join(workDir, 'clock.cjs');
      await writeFile(clockFile, CLOCK_PRELOAD);

      const port = await freePort();
      base = `http://127.0.0.1:${port}`;
      const env = {
        ...Object.fromEntries(HOST_ENV_KEYS.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]])),
        HOME: home,
        USERPROFILE: home,
        APPDATA: path.join(home, 'AppData', 'Roaming'),
        LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
        TMPDIR: tmp,
        TEMP: tmp,
        TMP: tmp,
        TOKENTRACKER_NO_TELEMETRY: '1',
        TOKENTRACKER_PROXY_ENV_APPLIED: '1',
        TOKENTRACKER_WSL_MODE: 'native-only',
        USAGE_CONTRACT_NOW: contract.now,
        NODE_OPTIONS: `--require "${clockFile.replaceAll('\\', '/')}"`,
      };
      server = spawn(process.execPath, [
        path.join(globalRoot, 'tokentracker-cli/bin/tracker.js'), 'serve', '--no-open', '--port', String(port),
      ], { env, stdio: 'ignore' });

      await eventually(async () => {
        const { status } = await call({ method: 'GET', path: '/functions/tokentracker-user-status', query: {}, headers: {} });
        if (status !== 200) throw new Error(`user-status ${status}`);
      }, { timeout: timeoutMs });

      await eventually(async () => {
        const response = await sync();
        if (response.status !== 200 || response.body?.ok !== true) {
          throw new Error(`local-sync ${response.status} ${JSON.stringify(response.body)}`);
        }
        const cursors = JSON.parse(await readFile(path.join(trackerDir, 'cursors.json'), 'utf8'));
        if (!cursors.migrations?.[GROUND_TRUTH_REPAIR_KEY]) throw new Error('first-sync Claude repair has not run yet');
      }, { timeout: timeoutMs, interval: 1_000 });

      const now = new Date(contract.now);
      const materialize = { workspacePrefix: contract.corpus.workspacePrefix, workspaceDir, now };
      extraClaudeRoots = [];
      for (const root of contract.corpus.roots) {
        const source = path.join(corpusDir, root.dir);
        if (root.profile === 'default') {
          await materializeRoot(source, path.join(home, '.claude'), materialize);
        } else {
          const target = path.join(workDir, 'roots', root.dir);
          await materializeRoot(source, target, materialize);
          extraClaudeRoots.push(target);
        }
      }
      await writeScanRoots();

      let previous = Number.NaN;
      await eventually(async () => {
        const response = await sync();
        if (response.status !== 200 || response.body?.ok !== true) {
          throw new Error(`local-sync ${response.status} ${JSON.stringify(response.body)}`);
        }
        const total = await fullRangeTotal(contract);
        const settled = total > 0 && total === previous;
        previous = total;
        if (!settled) throw new Error(`totals not settled yet (${total})`);
      }, { timeout: timeoutMs, interval: 1_000 });
    },
    projectKey(name) {
      const key = projects[name];
      if (!key) throw new Error(`unknown fixture project ${name}`);
      return key;
    },
    projectKeys() {
      return { ...projects };
    },
    request: call,
    async stop() {
      if (server && server.exitCode === null) {
        const exited = new Promise((resolve) => server.once('exit', resolve));
        server.kill();
        await exited;
      }
      if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}
