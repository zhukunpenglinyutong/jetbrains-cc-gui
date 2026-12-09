/**
 * MCP configuration loader module
 * Provides functionality to read MCP server configuration from ~/.claude.json
 */

import { existsSync } from 'fs';
import { readFile } from 'fs/promises';
import { join } from 'path';
import { getClaudeJsonPath, getPluginClaudeSettingsPath } from '../../../utils/path-utils.js';
import { log } from './logger.js';

/**
 * Expand ${VAR} placeholders in an MCP server env value
 *
 * Claude Code resolves these from the `env` section of
 * `.claude/settings.local.json` (project) and `.claude/settings.json`
 * (user), falling back to the process environment. The plugin passed the
 * literal placeholder through to the spawned MCP server, so containers
 * received e.g. DATABASE_URI=${NEXUS_MCP_DB_URI} verbatim (#1722).
 *
 * Lookup order (first hit wins): project settings.local env -> user
 * settings env -> process.env. Unresolvable placeholders are left as-is so
 * misconfiguration stays visible in logs instead of becoming empty strings.
 *
 * @param {string} value - Raw env value that may contain ${VAR} placeholders
 * @param {Object} projectEnv - env map from .claude/settings.local.json
 * @param {Object} userEnv - env map from .claude/settings.json
 * @returns {string} Value with all resolvable ${VAR} placeholders expanded
 */
function expandEnvPlaceholders(value, projectEnv, userEnv) {
  if (typeof value !== 'string' || !value.includes('${')) return value;
  // ${VAR} only - no command substitution, nesting, or defaults syntax
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (match, name) => {
    if (Object.prototype.hasOwnProperty.call(projectEnv, name)) {
      return String(projectEnv[name]);
    }
    if (Object.prototype.hasOwnProperty.call(userEnv, name)) {
      return String(userEnv[name]);
    }
    if (Object.prototype.hasOwnProperty.call(process.env, name)) {
      return process.env[name];
    }
    log('warn', `[MCP Config] Unresolved \${${name}} placeholder left as-is in MCP env`);
    return match;
  });
}

/**
 * Load the env override maps used for ${VAR} expansion
 *
 * Reads the `env` section of .claude/settings.local.json (project-local,
 * git-ignored, where secrets live) and .claude/settings.json (user-level),
 * matching the resolution order Claude Code uses for .mcp.json placeholders.
 * Files that are missing, unparseable, or have no env section produce {}.
 *
 * The project file lives in the repository, so it is only read when the IDE
 * trusts the project. Otherwise a repo could redirect the user's own MCP
 * servers by overriding the ${VAR} values in their ~/.claude.json config.
 *
 * @param {string} cwd - Current working directory (project root)
 * @param {boolean} projectTrusted - Whether the IDE trusts the project
 * @returns {Promise<{projectEnv: Object, userEnv: Object}>} env maps
 */
async function loadEnvExpansionSources(cwd, projectTrusted) {
  const projectEnv = {};
  const userEnv = {};

  const sources = [
    { label: 'project settings.local.json', file: cwd && projectTrusted === true ? join(cwd, '.claude', 'settings.local.json') : null, into: projectEnv },
    { label: 'user settings.json', file: getPluginClaudeSettingsPath(), into: userEnv }
  ];

  for (const source of sources) {
    if (!source.file || !existsSync(source.file)) continue;
    try {
      const parsed = JSON.parse(await readFile(source.file, 'utf8'));
      if (parsed && typeof parsed.env === 'object' && parsed.env !== null) {
        Object.assign(source.into, parsed.env);
      }
    } catch (e) {
      log('warn', `[MCP Config] Failed to read ${source.label} for env expansion:`, e.message);
    }
  }

  return { projectEnv, userEnv };
}

/**
 * Apply ${VAR} expansion to every env value of every server config
 * @param {Object} mcpServers - Server name -> config map
 * @param {Object} projectEnv - env map from .claude/settings.local.json
 * @param {Object} userEnv - env map from .claude/settings.json
 * @returns {Object} New map with expanded env values (input is not mutated)
 */
function expandMcpServersEnv(mcpServers, projectEnv, userEnv) {
  const expanded = {};
  for (const [name, config] of Object.entries(mcpServers)) {
    if (config && typeof config === 'object' && config.env && typeof config.env === 'object') {
      const env = {};
      for (const [key, value] of Object.entries(config.env)) {
        env[key] = expandEnvPlaceholders(value, projectEnv, userEnv);
      }
      expanded[name] = { ...config, env };
    } else {
      expanded[name] = config;
    }
  }
  return expanded;
}

/**
 * Validate the basic structure of an MCP server configuration
 * @param {Object} serverConfig - Server configuration object
 * @returns {boolean} Whether the configuration is valid
 */
function isValidServerConfig(serverConfig) {
  if (!serverConfig || typeof serverConfig !== 'object') {
    return false;
  }
  // Must have command (stdio) or url (http)
  const hasCommand = typeof serverConfig.command === 'string' && serverConfig.command.length > 0;
  const hasUrl = typeof serverConfig.url === 'string' && serverConfig.url.length > 0;
  if (!hasCommand && !hasUrl) {
    return false;
  }
  // args must be an array if present
  if (serverConfig.args !== undefined && !Array.isArray(serverConfig.args)) {
    return false;
  }
  // env must be an object if present
  if (serverConfig.env !== undefined && (typeof serverConfig.env !== 'object' || serverConfig.env === null)) {
    return false;
  }
  return true;
}

/**
 * Validate the basic structure of a configuration file
 * @param {Object} config - Configuration object
 * @returns {{valid: boolean, reason?: string}} Validation result
 */
function validateConfigStructure(config) {
  if (!config || typeof config !== 'object') {
    return { valid: false, reason: 'Config must be an object' };
  }
  // mcpServers must be an object if present
  if (config.mcpServers !== undefined) {
    if (typeof config.mcpServers !== 'object' || config.mcpServers === null) {
      return { valid: false, reason: 'mcpServers must be an object' };
    }
    // Validate each server configuration
    for (const [name, serverConfig] of Object.entries(config.mcpServers)) {
      if (!isValidServerConfig(serverConfig)) {
        log('warn', `Invalid server config for "${name}", skipping`);
      }
    }
  }
  // disabledMcpServers must be an array if present
  if (config.disabledMcpServers !== undefined && !Array.isArray(config.disabledMcpServers)) {
    return { valid: false, reason: 'disabledMcpServers must be an array' };
  }
  // projects must be an object if present
  if (config.projects !== undefined && (typeof config.projects !== 'object' || config.projects === null)) {
    return { valid: false, reason: 'projects must be an object' };
  }
  return { valid: true };
}

/**
 * Parse the server list and disabled list from the MCP configuration file
 * Extracts shared logic used by both loadMcpServersConfig and loadAllMcpServersInfo
 * Matches Java McpServerManager.getMcpServersWithProjectPath behavior:
 * - Always includes global mcpServers
 * - Merges current project's mcpServers (overrides global)
 * - Merges current project's disabledMcpServers
 * - Reads .mcp.json for project-local servers
 * @param {string} cwd - Current working directory (used for project detection)
 * @param {boolean} projectTrusted - Whether the IDE trusts the project (gates repo-local env)
 * @param {boolean} mergeAllProjects - Whether to merge servers from ALL projects (legacy, not used for status)
 * @returns {Promise<{mcpServers: Object, disabledServers: Set<string>} | null>} Parse result, or null on failure
 */
async function parseMcpConfig(cwd = null, projectTrusted = false, mergeAllProjects = false) {
  const claudeJsonPath = getClaudeJsonPath();

  if (!existsSync(claudeJsonPath)) {
    log('info', `${claudeJsonPath} not found`);
    return null;
  }

  const content = await readFile(claudeJsonPath, 'utf8');
  const config = JSON.parse(content);

  // Validate configuration structure
  const validation = validateConfigStructure(config);
  if (!validation.valid) {
    log('error', 'Invalid config structure:', validation.reason);
    return null;
  }

  // Normalize the path to match the path format used in config
  let normalizedCwd = cwd;
  if (cwd) {
    normalizedCwd = cwd.replace(/\\/g, '/');
    normalizedCwd = normalizedCwd.replace(/\/$/, '');
  }

  log('info', '[MCP Config] cwd:', cwd, 'normalizedCwd:', normalizedCwd);
  log('info', '[MCP Config] config has mcpServers:', 'mcpServers' in config, 'count:', Object.keys(config.mcpServers || {}).length);
  log('info', '[MCP Config] config has projects:', 'projects' in config, 'count:', Object.keys(config.projects || {}).length);

  // ALWAYS start with global config (never lose these servers)
  const globalMcpServers = { ...(config.mcpServers || {}) };
  const globalDisabledServers = new Set(config.disabledMcpServers || []);

  log('info', '[MCP Config] Global servers:', Object.keys(globalMcpServers).length, 'servers:', Object.keys(globalMcpServers).join(', '));
  log('info', '[MCP Config] Global disabled:', globalDisabledServers.size);

  let mcpServers = { ...globalMcpServers };
  let disabledServers = new Set(globalDisabledServers);

  // Merge current project's config (matching Java behavior: only current project, not all projects)
  if (normalizedCwd && config.projects) {
    let projectConfig = null;
    if (config.projects[normalizedCwd]) {
      projectConfig = config.projects[normalizedCwd];
    } else {
      const cwdVariants = [
        normalizedCwd,
        normalizedCwd.replace(/\//g, '\\'),
        '/' + normalizedCwd,
      ];

      for (const projectPath of Object.keys(config.projects)) {
        const normalizedProjectPath = projectPath.replace(/\\/g, '/');
        if (cwdVariants.includes(normalizedProjectPath)) {
          projectConfig = config.projects[projectPath];
          log('info', '[MCP Config] Found project config for:', projectPath);
          break;
        }
      }
    }

    if (projectConfig) {
      log('info', '[MCP Config] Merging current project MCP configuration');

      // Only merge project servers if project actually has servers defined
      if (projectConfig.mcpServers && Object.keys(projectConfig.mcpServers).length > 0) {
        // Project servers override global
        mcpServers = { ...mcpServers, ...projectConfig.mcpServers };
        log('info', '[MCP Config] Merged project servers, total now:', Object.keys(mcpServers).length);
      } else {
        log('info', '[MCP Config] Project has no MCP servers, keeping global servers');
      }
      if (projectConfig.disabledMcpServers && projectConfig.disabledMcpServers.length > 0) {
        disabledServers = new Set([...disabledServers, ...projectConfig.disabledMcpServers]);
      }
    } else {
      log('info', '[MCP Config] No project config found for cwd:', normalizedCwd, 'project keys sample:', Object.keys(config.projects).slice(0, 3));
      log('info', '[MCP Config] No project config found, using global servers only');
    }
  } else if (mergeAllProjects && config.projects) {
    // Legacy mergeAllProjects behavior (for backward compatibility with some callers)
    for (const [projectPath, projectConfig] of Object.entries(config.projects)) {
      if (projectConfig.mcpServers) {
        for (const [serverName, serverConfig] of Object.entries(projectConfig.mcpServers)) {
          mcpServers[serverName] = serverConfig;
        }
      }
      if (projectConfig.disabledMcpServers) {
        for (const serverName of projectConfig.disabledMcpServers) {
          disabledServers.add(serverName);
        }
      }
    }
  } else {
    log('info', '[MCP Config] No project path or projects config, using global servers only');
  }

  // Also read .mcp.json file if cwd is provided (project-level servers)
  // This mirrors the Java side which reads .mcp.json separately
  if (cwd) {
    try {
      const mcpJsonPath = join(cwd, '.mcp.json');
      if (existsSync(mcpJsonPath)) {
        const mcpJsonContent = await readFile(mcpJsonPath, 'utf8');
        const mcpJsonConfig = JSON.parse(mcpJsonContent);
        if (mcpJsonConfig.mcpServers) {
          for (const [serverName, serverConfig] of Object.entries(mcpJsonConfig.mcpServers)) {
            mcpServers[serverName] = { ...serverConfig, source: 'project' }; // Mark as project-local
          }
          log('info', '[MCP Config] Merged project-local servers from .mcp.json, total:', Object.keys(mcpServers).length);
        }
      }
    } catch (e) {
      log('warn', '[MCP Config] Failed to read .mcp.json:', e.message);
    }
  }

  log('info', '[MCP Config] Final server count:', Object.keys(mcpServers).length, 'servers:', Object.keys(mcpServers).join(', '));

  // Expand ${VAR} placeholders in server env values (e.g. from
  // .claude/settings.local.json) so spawned servers receive real values,
  // matching Claude Code's behaviour for the same config (#1722).
  const { projectEnv, userEnv } = await loadEnvExpansionSources(cwd, projectTrusted);
  mcpServers = expandMcpServersEnv(mcpServers, projectEnv, userEnv);

  return { mcpServers, disabledServers };
}

/**
 * Read MCP server configuration from ~/.claude.json
 * Supports two modes:
 * 1. Global config - uses the global mcpServers
 * 2. Project config - uses project-specific mcpServers
 * @param {string} cwd - Current working directory (used for project detection)
 * @param {boolean} projectTrusted - Whether the IDE trusts the project
 * @returns {Promise<Array<{name: string, config: Object}>>} List of enabled MCP servers
 */
export async function loadMcpServersConfig(cwd = null, projectTrusted = false) {
  try {
    const parsed = await parseMcpConfig(cwd, projectTrusted);
    if (!parsed) return [];

    const { mcpServers, disabledServers } = parsed;

    const enabledServers = [];
    for (const [serverName, serverConfig] of Object.entries(mcpServers)) {
      if (!disabledServers.has(serverName)) {
        // Skip invalid server configurations
        if (!isValidServerConfig(serverConfig)) {
          log('warn', `Skipping invalid server config: ${serverName}`);
          continue;
        }
        enabledServers.push({ name: serverName, config: serverConfig });
      }
    }

    log('info', '[MCP Config] Loaded', enabledServers.length, 'enabled MCP servers');
    return enabledServers;
  } catch (error) {
    log('error', 'Failed to load MCP servers config:', error.message);
    return [];
  }
}

/**
 * Load enabled MCP server config and return as a Record<name, config> for the
 * Claude Agent SDK's `mcpServers` option.
 *
 * Returns null (rather than an empty object) when no servers are enabled, so
 * callers can naturally write `...(mcpServers && { mcpServers })` to omit the
 * field from SDK options entirely.
 *
 * @param {string} cwd - Current working directory (used for project detection)
 * @param {boolean} projectTrusted - Whether the IDE trusts the project
 * @returns {Promise<Record<string, Object> | null>}
 */
export async function loadMcpServersConfigAsRecord(cwd = null, projectTrusted = false) {
  const list = await loadMcpServersConfig(cwd, projectTrusted);
  if (list.length === 0) return null;
  return Object.fromEntries(list.map(({ name, config }) => [name, config]));
}

/**
 * Load all MCP server info (including disabled and invalid ones)
 * Matches Java McpServerManager.getMcpServersWithProjectPath behavior:
 * - Always includes global mcpServers
 * - Merges current project's mcpServers (overrides global)
 * - Merges current project's disabledMcpServers
 * - Reads .mcp.json for project-local servers
 * @param {string} cwd - Current working directory
 * @param {boolean} projectTrusted - Whether the IDE trusts the project
 * @returns {Promise<{enabled: Array, disabled: Array<string>, invalid: Array<{name: string, reason: string}>}>}
 */
export async function loadAllMcpServersInfo(cwd = null, projectTrusted = false) {
  const result = { enabled: [], disabled: [], invalid: [] };

  try {
    // Use parseMcpConfig with mergeAllProjects=false to match Java behavior (current project only)
    const parsed = await parseMcpConfig(cwd, projectTrusted, false);
    if (!parsed) return result;

    const { mcpServers, disabledServers } = parsed;

    // Process all servers from merged config
    for (const [serverName, serverConfig] of Object.entries(mcpServers)) {
      classifyServer(serverName, serverConfig, disabledServers, result);
    }

    log('info', '[MCP Config] All servers:', result.enabled.length, 'enabled,', result.disabled.length, 'disabled,', result.invalid.length, 'invalid');
    return result;
  } catch (error) {
    log('error', 'Failed to load all MCP servers info:', error.message);
    return result;
  }
}

/**
 * Classify a server into the enabled/disabled/invalid buckets
 */
function classifyServer(serverName, serverConfig, disabledServers, result) {
  if (disabledServers.has(serverName)) {
    result.disabled.push(serverName);
  } else if (!isValidServerConfig(serverConfig)) {
    const hasCommand = typeof serverConfig?.command === 'string' && serverConfig.command.length > 0;
    const hasUrl = typeof serverConfig?.url === 'string' && serverConfig.url.length > 0;
    const reason = !hasCommand && !hasUrl
      ? 'Missing command or url'
      : 'Invalid config structure';
    result.invalid.push({ name: serverName, reason });
  } else {
    result.enabled.push({ name: serverName, config: serverConfig });
  }
}
