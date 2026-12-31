/**
 * Discover PI models via `pi --list-models`.
 * Output is a fixed-width table:
 *   provider     model             context  max-out  thinking  images
 *   anthropic    claude-sonnet-5   200.0K   64.0K    yes       yes
 */

import { spawnSync } from 'child_process';
import { homedir } from 'os';
import {
  buildCliSpawnEnv,
  decodeCliOutput,
  resolveCliSpawn,
  resolvePiCliPath,
} from '../../utils/cli-path.js';

function stripAnsi(input) {
  return String(input || '').replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

/**
 * Parse the `context` column of `pi --list-models` into a token count.
 *
 * PI prints a compact display string such as `128K`, `131.1K`, `16.4K` or `1.0M`;
 * the context ring needs the numeric window as its denominator.
 *
 * @param {unknown} value raw context column
 * @returns {number|null} positive integer token count, or null when unusable
 */
export function parsePiContextWindow(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? Math.round(value) : null;
  }
  if (typeof value !== 'string') return null;
  const match = /^(\d+(?:\.\d+)?)\s*([kKmM])?$/.exec(value.trim());
  if (!match) return null;
  const base = Number(match[1]);
  if (!Number.isFinite(base) || base <= 0) return null;
  const unit = (match[2] || '').toLowerCase();
  const scale = unit === 'm' ? 1_000_000 : unit === 'k' ? 1_000 : 1;
  const tokens = Math.round(base * scale);
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : null;
}

/**
 * Parse `pi --list-models` stdout into model entries.
 * @param {string} stdout
 * @returns {{ id: string, label: string, description?: string, contextWindow?: number }[]}
 */
export function parsePiModelsOutput(stdout) {
  const clean = stripAnsi(stdout);
  const seen = new Set();
  const models = [];
  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    // Columns are separated by 2+ spaces; provider/model must not contain spaces.
    const columns = line.split(/\s{2,}/).map((col) => col.trim()).filter(Boolean);
    if (columns.length < 2) continue;
    const [provider, model] = columns;
    // Skip the header row.
    if (provider === 'provider' && model === 'model') continue;
    const id = `${provider}/${model}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const [context, maxOut, thinking, images] = columns.slice(2);
    const details = [];
    if (context) details.push(`ctx ${context}`);
    if (thinking === 'yes') details.push('thinking');
    if (images === 'yes') details.push('vision');
    const modelEntry = {
      id,
      label: id,
      description: details.length > 0 ? details.join(' · ') : maxOut || id,
    };
    // Session files do not record the window, so the context ring looks it up from this list.
    const contextWindow = parsePiContextWindow(context);
    if (contextWindow !== null) {
      modelEntry.contextWindow = contextWindow;
    }
    models.push(modelEntry);
  }
  return models;
}

/**
 * Windows `pi.cmd` npm shim launched via `cmd.exe /d /s /c` can route all
 * output through stderr; prefer the non-empty stream for parsing.
 * @param {string} stdout
 * @param {string} stderr
 * @returns {string}
 */
export function pickParseSource(stdout, stderr) {
  return stdout.trim() ? stdout : stderr;
}

/**
 * List models available to the local PI CLI.
 * Prints a single JSON object to stdout (for channel-manager listModels).
 */
export function listModels() {
  const bin = resolvePiCliPath();
  const env = buildCliSpawnEnv(bin, homedir());

  let result;
  try {
    const invocation = resolveCliSpawn(bin, ['--list-models'], {
      env,
      timeout: 45_000,
      maxBuffer: 8 * 1024 * 1024,
      encoding: 'buffer',
    });
    result = spawnSync(invocation.file, invocation.args, invocation.options);
  } catch (error) {
    console.log(JSON.stringify({
      success: false,
      error: error?.message || String(error),
      models: [],
    }));
    return;
  }

  const stdout = decodeCliOutput(result.stdout);
  const stderr = decodeCliOutput(result.stderr);

  if (result.error) {
    const hint = result.error.code === 'ENOENT'
      ? 'PI CLI not found. Install it and ensure `pi` is on PATH (or set PI_BIN).'
      : (result.error.message || String(result.error));
    console.log(JSON.stringify({ success: false, error: hint, models: [] }));
    return;
  }

  if (result.status !== 0) {
    const errTail = stderr.trim().slice(-800);
    console.log(JSON.stringify({
      success: false,
      error: `pi --list-models failed (code ${result.status})${errTail ? `: ${errTail}` : ''}`,
      models: [],
    }));
    return;
  }

  const models = parsePiModelsOutput(pickParseSource(stdout, stderr));
  // Keep a default entry so UI always has a selectable fallback.
  if (models.length === 0) {
    models.push({
      id: 'auto',
      label: 'PI Auto',
      description: 'Use PI CLI default model',
    });
    // Diagnostic surface: status was 0 but the parser found nothing. Java's
    // CliModelsHandler logs `payload.debug` so we can tell apart "stdout was
    // empty", "format changed", and "spawn hit a different pi binary".
    const stdoutTail = stdout.replace(/\s+$/, '').slice(-400);
    const stderrTail = stderr.replace(/\s+$/, '').slice(-400);
    console.log(JSON.stringify({
      success: true,
      provider: 'pi',
      models,
      debug: {
        reason: 'parsePiModelsOutput returned no models',
        stdoutTail,
        stderrTail,
      },
    }));
    return;
  }

  console.log(JSON.stringify({ success: true, provider: 'pi', models }));
}
