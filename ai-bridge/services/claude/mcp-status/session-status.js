/**
 * MCP state of running chat sessions
 * A session already holds the user's OAuth token, so its state can be read without connecting
 * to a server, starting a process or running a command from the config.
 */

import { selectWorkingDirectory } from '../../../utils/path-utils.js';
import { projectTrustFor } from '../project-trust.js';
import { getAllRuntimes } from '../runtime-registry.js';
import { MCP_SESSION_STATUS_TIMEOUT } from './config.js';
import { loadAllMcpServersInfo } from './config-loader.js';
import { log } from './logger.js';

/**
 * Read the MCP state of one session; empty when the session does not answer in time
 */
async function readRuntime(runtime) {
  let timer;
  const expired = new Promise((resolve) => {
    timer = setTimeout(resolve, MCP_SESSION_STATUS_TIMEOUT, []);
  });
  try {
    return await Promise.race([runtime.query.mcpServerStatus(), expired]);
  } catch (error) {
    log('debug', '[MCP Status] Session state unavailable:', error.name);
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Get the state of the project's remote MCP servers from the running sessions of that project
 * @param {string} cwd - Working directory of the project
 * @param {boolean} projectTrusted - Whether the IDE trusts the project
 * @param {Iterable<Object>} [runtimes] - Test hook
 * @returns {Promise<Object[]>} List of { name, status, serverInfo, tools }, without configs or raw errors
 */
export async function getSessionMcpStatuses(cwd, projectTrusted, runtimes = getAllRuntimes()) {
  const directory = selectWorkingDirectory(cwd);
  const running = [...runtimes].filter((runtime) => !runtime.closed && runtime.query && runtime.cwd === directory);
  if (running.length === 0) return [];

  const [{ enabled }, ...lists] = await Promise.all([
    loadAllMcpServersInfo(directory, projectTrustFor(projectTrusted, cwd, directory)),
    ...running.map(readRuntime),
  ]);
  const urls = new Map(enabled.map(({ name, config }) => [name, config.url]));
  const statuses = new Map();
  for (const { name, status, serverInfo, tools, config } of lists.flat()) {
    // A session keeps the config it started with; its state says nothing about an edited server
    if (!config?.url || config.url !== urls.get(name)) continue;
    if (statuses.has(name) && status !== 'connected') continue;
    statuses.set(name, { name, status, serverInfo, tools });
  }
  return [...statuses.values()];
}
