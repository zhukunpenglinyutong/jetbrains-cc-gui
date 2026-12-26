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

function buildStatusQueryOptions(servers, cwd, projectTrusted) {
  const workingDirectory = selectWorkingDirectory(cwd);
  const stderr = (data) => log('debug', '[MCP SDK] stderr:', String(data ?? '').trim());
  return {
    cwd: workingDirectory,
    permissionMode: 'default',
    env: buildCliEnv(),
    // A status check must not run the user's session hooks.
    settings: { ...buildWebviewControlledSettingsOverride(), disableAllHooks: true },
    settingSources: settingSourcesFor(projectTrustFor(projectTrusted, cwd, workingDirectory)),
    mcpServers: Object.fromEntries(servers.map(({ name, config }) => [name, config])),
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
 * @param {Object} [deps] - Test hooks
 * @returns {Promise<Object[]>} SDK McpServerStatus entries; servers still connecting at the deadline stay 'pending'
 * @throws When the SDK is missing, fails, or does not answer in time
 */
export async function querySdkMcpStatus(servers, cwd = null, projectTrusted = false,
  { queryFn, timeoutMs = MCP_SDK_STATUS_TIMEOUT } = {}) {
  const query = queryFn ?? (await ensureClaudeSdk()).query;
  const prompt = new AsyncStream();
  const result = query({ prompt, options: buildStatusQueryOptions(servers, cwd, projectTrusted) });
  const deadline = Date.now() + timeoutMs;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Claude Code did not report MCP status in time')), timeoutMs);
  });

  let statuses = null;
  try {
    do {
      if (statuses) await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
      statuses = await Promise.race([result.mcpServerStatus(), timeout]);
    } while (statuses.some(({ status }) => status === 'pending') && Date.now() + POLL_INTERVAL_MS < deadline);
    return statuses;
  } catch (error) {
    if (statuses) return statuses;
    throw error;
  } finally {
    clearTimeout(timer);
    prompt.done();
    result.close();
  }
}
