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
 * - session-status.js: Status and tools as seen by a running chat session (used by the daemon)
 * - mcp-errors.js: Error codes and texts that are safe to show
 */

import { MCP_QUERY_DEADLINE } from './config.js';
import { log } from './logger.js';
import { errorFields } from './mcp-errors.js';
import { loadMcpServersConfig, loadAllMcpServersInfo } from './config-loader.js';
import { verifyHttpServerStatus } from './http-verifier.js';
import { verifySseServerStatus } from './sse-verifier.js';
import { verifyStdioServerStatus } from './stdio-verifier.js';
import { getHttpServerTools } from './http-tools-getter.js';
import { getSseServerTools } from './sse-tools-getter.js';
import { getStdioServerTools } from './stdio-tools-getter.js';
import { hasExplicitAuthorization } from './mcp-protocol.js';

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
function mayHaveOAuthToken({ errorCode }, serverConfig) {
  return (errorCode === 'http_401' || errorCode === 'http_403') && !hasExplicitAuthorization(serverConfig);
}

/**
 * Resolve to the fallback when the promise is still running at the deadline
 */
function beforeDeadline(promise, fallback) {
  let timer;
  const expired = new Promise((resolve) => {
    timer = setTimeout(resolve, MCP_QUERY_DEADLINE, fallback);
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

/**
 * Probe a server directly; when it rejects the request for lack of the user's OAuth token,
 * report the state that a running chat session has for it
 */
async function getEnabledServerStatus({ name, config }, sessionStatuses) {
  const probe = await beforeDeadline(
    verifyMcpServerStatus(name, config),
    { name, status: 'failed', serverInfo: null, ...errorFields('timeout') }
  );
  if (!mayHaveOAuthToken(probe, config)) return probe;

  const session = sessionStatuses.find((entry) => entry.name === name);
  if (session?.status === 'connected') {
    return { name, status: 'connected', serverInfo: session.serverInfo ?? null };
  }
  if (session?.status === 'pending') return { name, status: 'pending', serverInfo: null };
  if (session?.status === 'failed') return probe;
  return { name, status: 'needs-auth', serverInfo: null, ...errorFields('auth_required') };
}

/**
 * Get the connection status of all MCP servers
 * Includes enabled, disabled, and invalid servers so the frontend gets a complete picture
 * @param {string} cwd - Current working directory (used to detect project config)
 * @param {boolean} projectTrusted - Whether the IDE trusts the project
 * @param {Object[]} sessionStatuses - Result of getSessionMcpStatuses in the daemon
 * @returns {Promise<Object[]>} List of MCP server statuses
 */
export async function getMcpServersStatus(cwd = null, projectTrusted = false, sessionStatuses = []) {
  try {
    const allServers = await loadAllMcpServersInfo(cwd, projectTrusted);

    log('info', 'Found', allServers.enabled.length, 'enabled,',
      allServers.disabled.length, 'disabled,',
      allServers.invalid.length, 'invalid MCP servers');

    const enabledResults = await Promise.all(
      allServers.enabled.map((server) => getEnabledServerStatus(server, sessionStatuses)));

    // Generate failed status for disabled servers (with reason)
    const disabledResults = allServers.disabled.map(name => ({
      name,
      status: 'failed',
      ...errorFields('disabled'),
    }));

    // Generate failed status for servers with invalid config (with reason)
    const invalidResults = allServers.invalid.map(({ name }) => ({
      name,
      status: 'failed',
      ...errorFields('invalid_config'),
    }));

    const results = [...enabledResults, ...disabledResults, ...invalidResults];

    log('info', '[MCP Status] Completed: total', results.length, 'servers (',
      enabledResults.length, 'verified,',
      disabledResults.length, 'disabled,',
      invalidResults.length, 'invalid)');

    return results;
  } catch (error) {
    log('error', 'Failed to get MCP servers status:', error.name);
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
 * The direct request comes first because a session does not report input schemas. The session's
 * list is used only when the server rejects that request for lack of the user's OAuth token.
 * @param {string} serverName - Server name
 * @param {Object} serverConfig - Server configuration
 * @param {Object[]} sessionStatuses - Result of getSessionMcpStatuses in the daemon
 * @returns {Promise<Object>} Tools list response
 */
export async function getClaudeMcpServerTools(serverName, serverConfig, sessionStatuses = []) {
  const direct = await beforeDeadline(
    getMcpServerTools(serverName, serverConfig),
    { name: serverName, tools: [], serverType: serverConfig.type || 'stdio', ...errorFields('timeout') }
  );
  if (!mayHaveOAuthToken(direct, serverConfig)) return direct;

  const session = sessionStatuses.find((entry) => entry.name === serverName);
  if (session?.status === 'connected') {
    // Claude Code also reports a connected server without tools when tools/list was denied
    if (!session.tools?.length) return { ...direct, ...errorFields('access_unconfirmed') };
    const { errorCode, ...rest } = direct;
    return { ...rest, tools: session.tools, error: null };
  }
  if (session?.status === 'pending') return { ...direct, ...errorFields('timeout') };
  if (session?.status === 'failed') return direct;
  return { ...direct, ...errorFields('auth_required') };
}
