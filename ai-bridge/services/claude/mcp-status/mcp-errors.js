/**
 * MCP check errors
 * The UI, its cache and the logs get a code and a fixed text. What a server or process wrote
 * may repeat credentials, so it never becomes part of an error.
 */

const ERROR_TEXT = {
  access_unconfirmed: 'Claude Code is connected, but access to the tools could not be confirmed.',
  auth_required: 'Authentication required. Run /mcp in Claude Code to sign in.',
  connection_failed: 'Could not connect to the server.',
  disabled: 'Server is disabled',
  invalid_config: 'Invalid server configuration',
  invalid_response: 'The server sent an invalid response.',
  process_failed: 'The server process could not start or stopped before responding.',
  server_error: 'The server reported an error.',
  timeout: 'The server did not respond in time.',
};

/**
 * @param {string} errorCode - Key of ERROR_TEXT or http_<status>
 * @returns {{errorCode: string, error: string}}
 */
export function errorFields(errorCode) {
  return { errorCode, error: ERROR_TEXT[errorCode] ?? errorCode.replace('http_', 'HTTP ') };
}

/** Error with a code from errorFields */
export class McpError extends Error {
  constructor(errorCode) {
    super(errorFields(errorCode).error);
    this.errorCode = errorCode;
  }
}

/**
 * Classify whatever a probe threw
 * @param {Error} error - Thrown error
 * @returns {string} Error code
 */
export function getErrorCode(error) {
  if (error?.errorCode) return error.errorCode;
  if (error?.name === 'AbortError') return 'timeout';
  // fetch reports network failures as TypeError
  if (error?.name === 'TypeError') return 'connection_failed';
  return 'invalid_response';
}
