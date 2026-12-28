/**
 * MCP server status detection service
 * Verifies MCP server connectivity and retrieves tool listings
 *
 * Module structure:
 * - config.js: Configuration constants and security whitelists
 * - logger.js: Logging system
 * - mcp-protocol.js: MCP protocol utility functions
 * - command-validator.js: Command whitelist validation
 * - server-info-parser.js: Server info parsing
 * - process-manager.js: Process management
 * - http-verifier.js: HTTP/Streamable HTTP server verification
 * - sse-verifier.js: SSE transport server verification
 * - stdio-verifier.js: STDIO server verification
 * - config-loader.js: Configuration loading
 * - http-tools-getter.js: HTTP tools retrieval
 * - sse-tools-getter.js: SSE tools retrieval
 * - stdio-tools-getter.js: STDIO tools retrieval
 * - sdk-status.js: Status and tools as seen by Claude Code itself
 */

import { MCP_QUERY_DEADLINE, MCP_SDK_STATUS_TIMEOUT } from './config.js';
import { log } from './logger.js';
import { loadMcpServersConfig, loadAllMcpServersInfo } from './config-loader.js';
import { verifyHttpServerStatus } from './http-verifier.js';
import { verifySseServerStatus } from './sse-verifier.js';
import { verifyStdioServerStatus } from './stdio-verifier.js';
import { getHttpServerTools } from './http-tools-getter.js';
import { getSseServerTools } from './sse-tools-getter.js';
import { getStdioServerTools } from './stdio-tools-getter.js';
import { hasExplicitAuthorization } from './mcp-protocol.js';
import { querySdkMcpStatus } from './sdk-status.js';

// Re-export config loading functions
export { loadMcpServersConfig, loadAllMcpServersInfo } from './config-loader.js';

/**
 * Verify the connection status of a single MCP server
 * @param {string} serverName - Server name
 * @param {Object} serverConfig - Server configuration
 * @returns {Promise<Object>} Server status info { name, status, serverInfo, error? }
 */
export async function verifyMcpServerStatus(serverName, serverConfig) {
  const serverType = serverConfig.type || 'stdio';

  // SSE transport uses a different handshake (GET stream → endpoint discovery → POST)
  if (serverType === 'sse') {
    return verifySseServerStatus(serverName, serverConfig);
  }

  // Streamable HTTP / generic HTTP use direct POST
  if (serverType === 'http' || serverType === 'streamable-http') {
    return verifyHttpServerStatus(serverName, serverConfig);
  }

  // STDIO transport server
  return verifyStdioServerStatus(serverName, serverConfig);
}

/**
 * Whether a server rejected a request that carried no Authorization from the user's config,
 * so an OAuth token held by Claude Code may still open it
 */
function mayHaveOAuthToken({ httpStatus }, serverConfig) {
  return (httpStatus === 401 || httpStatus === 403) && !hasExplicitAuthorization(serverConfig);
}

/**
 * Resolve to the fallback when the promise is still running at the deadline
 */
function beforeDeadline(promise, deadline, fallback) {
  let timer;
  const expired = new Promise((resolve) => {
    timer = setTimeout(resolve, Math.max(0, deadline - Date.now()), fallback);
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

/**
 * Ask Claude Code about servers within the time left; servers it cannot answer for are missing from the map
 */
async function askClaudeCode(servers, cwd, projectTrusted, deadline, querySdkStatus) {
  const timeoutMs = Math.min(MCP_SDK_STATUS_TIMEOUT, deadline - Date.now());
  if (servers.length === 0 || timeoutMs <= 0) return new Map();
  try {
    const statuses = await querySdkStatus(servers, cwd, projectTrusted, { timeoutMs });
    return new Map(statuses.map((entry) => [entry.name, entry]));
  } catch (error) {
    log('warn', '[MCP Status] Claude Code status unavailable, keeping direct results:', error.message);
    return new Map();
  }
}

/**
 * Probe enabled servers directly, then ask Claude Code about those that may need its OAuth token
 */
async function getEnabledServersStatus(servers, cwd, projectTrusted, querySdkStatus) {
  const deadline = Date.now() + MCP_QUERY_DEADLINE;
  const probes = await Promise.all(servers.map(({ name, config }) => beforeDeadline(
    verifyMcpServerStatus(name, config),
    deadline,
    { name, status: 'pending', serverInfo: null, error: 'Connection timeout' }
  )));
  const rejected = servers.filter(({ config }, index) => mayHaveOAuthToken(probes[index], config));
  const statuses = await askClaudeCode(rejected, cwd, projectTrusted, deadline, querySdkStatus);

  return probes.map(({ httpStatus, ...probe }) => {
    const entry = statuses.get(probe.name);
    if (!entry) return probe;
    return {
      name: probe.name,
      status: entry.status,
      serverInfo: entry.serverInfo ?? null,
      ...(entry.error && { error: entry.error }),
    };
  });
}

/**
 * Get the connection status of all MCP servers
 * Includes enabled, disabled, and invalid servers so the frontend gets a complete picture
 * @param {string} cwd - Current working directory (used to detect project config)
 * @param {boolean} projectTrusted - Whether the IDE trusts the project
 * @param {Function} [querySdkStatus] - Test hook
 * @returns {Promise<Object[]>} List of MCP server statuses
 */
export async function getMcpServersStatus(cwd = null, projectTrusted = false, querySdkStatus = querySdkMcpStatus) {
  try {
    const allServers = await loadAllMcpServersInfo(cwd, projectTrusted);

    log('info', 'Found', allServers.enabled.length, 'enabled,',
      allServers.disabled.length, 'disabled,',
      allServers.invalid.length, 'invalid MCP servers');

    const enabledResults = await getEnabledServersStatus(allServers.enabled, cwd, projectTrusted, querySdkStatus);

    // Generate failed status for disabled servers (with reason)
    const disabledResults = allServers.disabled.map(name => ({
      name,
      status: 'failed',
      error: 'Server is disabled',
    }));

    // Generate failed status for servers with invalid config (with reason)
    const invalidResults = allServers.invalid.map(({ name, reason }) => ({
      name,
      status: 'failed',
      error: `Invalid config: ${reason}`,
    }));

    const results = [...enabledResults, ...disabledResults, ...invalidResults];

    log('info', '[MCP Status] Completed: total', results.length, 'servers (',
      enabledResults.length, 'verified,',
      disabledResults.length, 'disabled,',
      invalidResults.length, 'invalid)');

    return results;
  } catch (error) {
    log('error', 'Failed to get MCP servers status:', error.message);
    return [];
  }
}

/**
 * Send a tools/list request to a connected MCP server
 * @param {string} serverName - Server name
 * @param {Object} serverConfig - Server configuration
 * @returns {Promise<Object>} Tools list response
 */
export async function getMcpServerTools(serverName, serverConfig) {
  const serverType = serverConfig.type || 'stdio';

  // SSE transport uses endpoint discovery before sending requests
  if (serverType === 'sse') {
    return getSseServerTools(serverName, serverConfig);
  }

  // Streamable HTTP / generic HTTP use direct POST
  if (serverType === 'http' || serverType === 'streamable-http') {
    return getHttpServerTools(serverName, serverConfig);
  }

  return getStdioServerTools(serverName, serverConfig);
}

/**
 * Get the tools of a Claude MCP server
 * The direct request comes first because the SDK does not report input schemas. Claude Code
 * is asked only when the server rejects that request for lack of the user's OAuth token.
 * @param {string} serverName - Server name
 * @param {Object} serverConfig - Server configuration
 * @param {string} cwd - Current working directory
 * @param {boolean} projectTrusted - Whether the IDE trusts the project
 * @param {Function} [querySdkStatus] - Test hook
 * @returns {Promise<Object>} Tools list response
 */
export async function getClaudeMcpServerTools(serverName, serverConfig, cwd = null, projectTrusted = false,
  querySdkStatus = querySdkMcpStatus) {
  const deadline = Date.now() + MCP_QUERY_DEADLINE;
  const { httpStatus, ...direct } = await beforeDeadline(
    getMcpServerTools(serverName, serverConfig),
    deadline,
    { name: serverName, tools: [], error: 'Connection timeout', serverType: serverConfig.type || 'stdio' }
  );
  if (!mayHaveOAuthToken({ httpStatus }, serverConfig)) return direct;

  const statuses = await askClaudeCode(
    [{ name: serverName, config: serverConfig }], cwd, projectTrusted, deadline, querySdkStatus);
  const entry = statuses.get(serverName);
  if (entry?.status === 'connected') {
    return { ...direct, tools: entry.tools ?? [], error: null };
  }
  if (entry?.status === 'needs-auth') {
    return { ...direct, error: 'Authentication required. Run /mcp in Claude Code to sign in.' };
  }
  return { ...direct, error: entry?.error || direct.error };
}
