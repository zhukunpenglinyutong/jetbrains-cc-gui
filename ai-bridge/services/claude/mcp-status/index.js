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

import { log } from './logger.js';
import { loadMcpServersConfig, loadAllMcpServersInfo } from './config-loader.js';
import { verifyHttpServerStatus } from './http-verifier.js';
import { verifySseServerStatus } from './sse-verifier.js';
import { verifyStdioServerStatus } from './stdio-verifier.js';
import { getHttpServerTools } from './http-tools-getter.js';
import { getSseServerTools } from './sse-tools-getter.js';
import { getStdioServerTools } from './stdio-tools-getter.js';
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
 * Get the status of enabled servers from Claude Code, or probe them directly when it is unavailable
 */
async function getEnabledServersStatus(servers, cwd, projectTrusted, querySdkStatus) {
  if (servers.length === 0) return [];
  try {
    const statuses = new Map(
      (await querySdkStatus(servers, cwd, projectTrusted)).map((entry) => [entry.name, entry])
    );
    return servers.map(({ name }) => {
      const entry = statuses.get(name);
      if (!entry) {
        return { name, status: 'failed', serverInfo: null, error: 'Server was not loaded by Claude Code' };
      }
      return {
        name,
        status: entry.status,
        serverInfo: entry.serverInfo ?? null,
        ...(entry.error && { error: entry.error }),
      };
    });
  } catch (error) {
    log('warn', '[MCP Status] Claude Code status unavailable, probing servers directly:', error.message);
    return Promise.all(servers.map(({ name, config }) => verifyMcpServerStatus(name, config)));
  }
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
  const direct = await getMcpServerTools(serverName, serverConfig);
  if (!/\bHTTP 40[13]\b/.test(direct.error || '')) return direct;

  try {
    const statuses = await querySdkStatus([{ name: serverName, config: serverConfig }], cwd, projectTrusted);
    const entry = statuses.find(({ name }) => name === serverName);
    if (entry?.status === 'connected') {
      return { ...direct, tools: entry.tools ?? [], error: null };
    }
    if (entry?.status === 'needs-auth') {
      return { ...direct, error: 'Authentication required. Run /mcp in Claude Code to sign in.' };
    }
  } catch (error) {
    log('warn', '[MCP Tools] Claude Code tools unavailable for', serverName + ':', error.message);
  }
  return direct;
}
