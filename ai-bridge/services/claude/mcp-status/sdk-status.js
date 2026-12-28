/**
 * MCP status through the Claude Agent SDK
 * Claude Code owns the OAuth tokens of remote servers, so only it can tell a
 * signed-in server from one that still needs authentication.
 */

import { buildCliEnv, buildWebviewControlledSettingsOverride } from '../../../config/api-config.js';
import { AsyncStream } from '../../../utils/async-stream.js';
import { claudeCliSdkOptions, getClaudeCliPathOverride } from '../../../utils/claude-cli-path.js';
import { selectWorkingDirectory } from '../../../utils/path-utils.js';
import { ensureClaudeSdk } from '../message-utils.js';
import { projectTrustFor, settingSourcesFor } from '../project-trust.js';
import { MCP_SDK_STATUS_TIMEOUT } from './config.js';
import { log } from './logger.js';

const POLL_INTERVAL_MS = 250;
const STARTUP_RESERVE_MS = 5000;
const UNRESOLVED_ERROR = 'Claude Code did not finish connecting to this server. Refresh to try again.';

function buildStatusQueryOptions(cwd, projectTrusted, timeoutMs) {
  const workingDirectory = selectWorkingDirectory(cwd);
  const stderr = (data) => log('debug', '[MCP SDK] stderr:', String(data ?? '').trim());
  const { env } = buildWebviewControlledSettingsOverride();
  // Claude Code answers nothing until every server has connected or timed out, so one
  // hanging server must give up before the query deadline.
  const connectTimeoutMs = Math.max(1000, timeoutMs - STARTUP_RESERVE_MS);
  return {
    cwd: workingDirectory,
    permissionMode: 'default',
    env: buildCliEnv(),
    // A status check must not run the user's session hooks.
    settings: { env: { ...env, MCP_TIMEOUT: String(connectTimeoutMs) }, disableAllHooks: true },
    settingSources: settingSourcesFor(projectTrustFor(projectTrusted, cwd, workingDirectory)),
    strictMcpConfig: true,
    persistSession: false,
    stderr,
    ...claudeCliSdkOptions(getClaudeCliPathOverride(), { stderr })
  };
}

/**
 * Connect the given servers in a short-lived Claude Code process and read their status.
 * No prompt is sent, so no model request is made.
 * @param {Array<{name: string, config: Object}>} servers - Enabled servers
 * @param {string|null} cwd - Current working directory
 * @param {boolean} projectTrusted - Whether the IDE trusts the project
 * @param {Object} [options]
 * @param {number} [options.timeoutMs] - Time limit for the whole query
 * @param {Function} [options.queryFn] - Test hook
 * @returns {Promise<Object[]>} SDK McpServerStatus entries; servers left unresolved are 'failed' with a retry hint
 * @throws When the SDK is missing, fails, or does not answer in time
 */
export async function querySdkMcpStatus(servers, cwd = null, projectTrusted = false,
  { queryFn, timeoutMs = MCP_SDK_STATUS_TIMEOUT } = {}) {
  const deadline = Date.now() + timeoutMs;
  const query = queryFn ?? (await ensureClaudeSdk()).query;
  const prompt = new AsyncStream();
  const result = query({ prompt, options: buildStatusQueryOptions(cwd, projectTrusted, timeoutMs) });
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Claude Code did not report MCP status in time')),
      Math.max(0, deadline - Date.now()));
  });

  let statuses = null;
  try {
    // Sent over stdin: the mcpServers option would put headers on the process command line.
    // The control request rejects the streamable-http alias that config files may use.
    await Promise.race([
      result.setMcpServers(Object.fromEntries(servers.map(({ name, config }) =>
        [name, config.type === 'streamable-http' ? { ...config, type: 'http' } : config]))),
      timeout
    ]);
    do {
      if (statuses) await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
      statuses = await Promise.race([result.mcpServerStatus(), timeout]);
    } while (statuses.some(({ status }) => status === 'pending') && Date.now() + POLL_INTERVAL_MS < deadline);
  } catch (error) {
    if (!statuses) throw error;
    log('warn', '[MCP SDK] Status polling stopped early:', error.message);
  } finally {
    clearTimeout(timer);
    prompt.done();
    result.close();
  }
  return statuses.map((entry) => entry.status === 'pending'
    ? { name: entry.name, status: 'failed', error: UNRESOLVED_ERROR }
    : entry);
}
