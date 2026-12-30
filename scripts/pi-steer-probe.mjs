/**
 * Minimal RPC probe for pi steering semantics.
 *
 * Spawns `pi --mode rpc`, asks for a tool call, sends a `steer` mid-run and
 * records the raw JSONL transcript so we can see what pi actually emits.
 *
 * Usage: node scripts/pi-steer-probe.mjs <model> [--raw]
 */
import { raw, report, startPi } from './pi-probe-cli.mjs';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const outFile = join(process.cwd(), 'pi-steer-probe.log');

const child = startPi(['--no-session']);
const log = [];
const record = (dir, line) => {
  if (raw) log.push(dir + ' ' + line);
};

const send = (obj) => {
  const line = JSON.stringify(obj);
  record('>>', line);
  child.stdin.write(`${line}\n`);
};

let buffer = '';
let steered = false;
let promptAt = 0;
const timeline = [];

const finish = (code) => {
  if (raw) writeFileSync(outFile, log.join('\n'), { mode: 0o600, flag: 'wx' });
  report(timeline);
  process.exit(code);
};

child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).replace(/\r$/, '');
    buffer = buffer.slice(idx + 1);
    if (!line.trim()) continue;
    record('<<', line);
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type === 'response' && event.id === 's1') {
      if (!event.success) finish(1);
      if (event.success) {
        promptAt = Date.now();
        send({
          id: 'p1',
          type: 'prompt',
          message:
            "Use the bash tool to run node -e \"setTimeout(() => {}, 6000)\", wait for it, then reply DONE",
        });
      }
    }
    if (event.type === 'tool_execution_start') {
      timeline.push({ at: Date.now() - promptAt, event: 'tool_execution_start', tool: event.toolName });
      if (!steered) {
        steered = true;
        send({
          id: 'st1',
          type: 'steer',
          message: 'Change of plan: reply with exactly STEERED and do not run any more tools.',
        });
      }
    }
    if (event.type === 'queue_update') {
      timeline.push({
        at: Date.now() - promptAt,
        event: 'queue_update',
        steering: event.steering,
        followUp: event.followUp,
      });
    }
    if (event.type === 'message_start' || event.type === 'message_end') {
      const msg = event.message || {};
      timeline.push({
        at: Date.now() - promptAt,
        event: event.type,
        role: msg.role,
        steering: msg.steering,
        text: typeof msg.content === 'string' ? msg.content.slice(0, 80) : undefined,
      });
    }
    if (event.type === 'agent_settled') {
      timeline.push({ at: Date.now() - promptAt, event: 'agent_settled', aborted: event.aborted });
      setTimeout(() => {
        child.stdin.end();
        finish(0);
      }, 500);
    }
  }
});

child.stderr.setEncoding('utf8');
child.stderr.on('data', (chunk) => record('!!', chunk.trimEnd()));

setTimeout(() => send({ id: 's1', type: 'get_state' }), 500);

child.on('exit', (code, signal) => {
  console.log(`\nchild exit code=${code} signal=${signal}`);
});

setTimeout(() => {
  console.error('timeout after 120s');
  child.kill();
  finish(2);
}, 120_000);
