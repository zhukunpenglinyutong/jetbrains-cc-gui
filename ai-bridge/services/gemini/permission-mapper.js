/**
 * Maps unified permission modes to and from Antigravity CLI (agy) posture flags.
 */
export class GeminiPermissionMapper {
  /**
   * Converts a unified permission mode (and optional independent sandbox toggle)
   * to agy CLI spawn flags.
   *
   * @param {string} unifiedMode Unified permission mode identifier ('default'|'plan'|'acceptEdits'|'auto'|'bypassPermissions'|'sandbox').
   * @param {{ sandbox?: boolean }} [options] Independent sandbox toggle (combinable with any mode).
   * @returns {{args: string[]}} cli flags to append to the spawn arguments
   */
  static toProvider(unifiedMode, { sandbox = false } = {}) {
    const normalized = typeof unifiedMode === 'string' ? unifiedMode.trim().toLowerCase() : '';
    const args = [];
    switch (normalized) {
      case 'plan':
        args.push('--mode', 'plan');
        break;
      case 'acceptedits':
      case 'accept-edits':
      case 'accept_edits':
        args.push('--mode', 'accept-edits');
        break;
      case 'auto':
        args.push('--mode', 'auto');
        break;
      case 'bypasspermissions':
        args.push('--dangerously-skip-permissions');
        break;
      case 'sandbox':
        args.push('--sandbox');
        return { args };
      default:
        // Deny-by-default outside the chosen posture — no auto-approve flags.
        break;
    }
    if (sandbox) {
      args.push('--sandbox');
    }
    return { args };
  }

  /**
   * Converts agy CLI spawn flags back to a unified permission mode.
   *
   * @param {string[]|{args?: string[]}} providerConfig Spawn arguments array or object wrapper containing args.
   * @returns {string} unified permission mode ('default' when unrecognized)
   */
  static fromProvider(providerConfig) {
    const args = Array.isArray(providerConfig)
      ? providerConfig
      : (Array.isArray(providerConfig && providerConfig.args) ? providerConfig.args : []);
    if (args.includes('--dangerously-skip-permissions')) return 'bypassPermissions';
    // Check explicit --mode before --sandbox so orthogonal combinations like
    // ['--mode', 'plan', '--sandbox'] preserve the permission mode.
    const modeIndex = args.indexOf('--mode');
    if (modeIndex !== -1) {
      if (args[modeIndex + 1] === 'plan') return 'plan';
      if (args[modeIndex + 1] === 'accept-edits') return 'acceptEdits';
      if (args[modeIndex + 1] === 'auto') return 'auto';
    }
    if (args.includes('--sandbox')) return 'sandbox';
    return 'default';
  }
}
