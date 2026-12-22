import { canUseTool, requestPlanApproval, SAFE_ALWAYS_ALLOW_TOOLS, EDIT_TOOLS, EXECUTION_TOOLS } from '../../permission-handler.js';
import { debugLog } from '../../permission-ipc.js';
import { isKnownStaticSkill, projectHasAutoApproveRules } from './project-permission-rules.js';

/**
 * Sessions that invoked a skill the hook cannot vouch for (see isKnownStaticSkill). The
 * CLI discovers skills in subdirectories while it works, and an invoked skill can approve
 * tools by itself (allowed-tools, its own hooks), so from then on side-effect tools ask
 * again for the rest of the session. Kept per session id, because a hook is created per
 * query while the CLI session, and the skills it invoked, can span several queries.
 */
const sessionsWithUnvettedSkills = new Set();

function invokedSkillName(toolName, toolInput) {
  if (toolName === 'Skill') return toolInput?.skill;
  if (toolName === 'SlashCommand' && typeof toolInput?.command === 'string') {
    return toolInput.command.trim().split(/\s/, 1)[0];
  }
  return undefined;
}

/**
 * Plan mode allowed tools.
 * In plan mode, only read-only/exploration tools and specific planning tools are allowed.
 * Write/Edit/Bash are NOT in this list — they go through canUseTool for explicit permission.
 *
 * Matches CLI behavior:
 * - SAFE_ALWAYS_ALLOW_TOOLS are auto-approved (handled before this check)
 * - WebFetch/WebSearch are allowed for exploration (read-only in practice)
 * - Write/Edit require canUseTool (plan file writes only)
 * - Bash requires canUseTool
 * - ExitPlanMode triggers plan approval dialog
 */
const PLAN_MODE_ALLOWED_TOOLS = new Set([
  // Read-only tools (not in SAFE_ALWAYS_ALLOW_TOOLS but safe for exploration)
  'WebFetch', 'WebSearch',
  // MCP read-only
  'ListMcpResources', 'ListMcpResourcesTool',
  'ReadMcpResource', 'ReadMcpResourceTool',
  // Specific MCP tools commonly used in exploration
  'mcp__ace-tool__search_context',
  'mcp__context7__resolve-library-id',
  'mcp__context7__query-docs',
  'mcp__conductor__GetWorkspaceDiff',
  'mcp__conductor__GetTerminalOutput',
  'mcp__conductor__AskUserQuestion',
  'mcp__conductor__DiffComment',
  'mcp__time__get_current_time',
  'mcp__time__convert_time',
]);

/**
 * Read-only MCP tool detection — a positive allowlist (default-deny).
 *
 * MCP tool names are allowlisted by their complete name. An MCP server can choose any action
 * name, so action prefixes are not enough to prove that a tool is side-effect free. Unknown or
 * ambiguous MCP tools fall through to 'ask' (both default and plan mode), safe by default.
 */
const READ_ONLY_MCP_TOOLS = new Set([
  'mcp__ace-tool__search_context',
  'mcp__context7__resolve-library-id',
  'mcp__context7__query-docs',
  'mcp__conductor__GetWorkspaceDiff',
  'mcp__conductor__GetTerminalOutput',
  'mcp__time__get_current_time',
  'mcp__time__convert_time',
]);

function isReadOnlyMcpTool(toolName) {
  return typeof toolName === 'string' && READ_ONLY_MCP_TOOLS.has(toolName);
}

const PLAN_FILE_NAME = 'PLAN.md';

function isPlanFilePath(filePath, cwd) {
  if (!filePath || typeof filePath !== 'string') return false;
  const workingDir = cwd || process.cwd();
  // Normalize separators but preserve case for directory comparison (Linux is case-sensitive)
  const normalizedPath = filePath.replace(/\\/g, '/');
  const normalizedCwd = workingDir.replace(/\\/g, '/');
  // Only compare filename case-insensitively (PLAN.md, plan.md, Plan.md are all valid)
  const fileName = normalizedPath.split('/').pop() || '';
  if (fileName.toLowerCase() !== 'plan.md') return false;
  // Check if the file is in the project root (CWD)
  if (normalizedPath.startsWith(normalizedCwd + '/') || normalizedPath.startsWith(normalizedCwd)) return true;
  if (!normalizedPath.includes('/')) return true; // Relative path like "PLAN.md"
  return false;
}

/**
 * Extract all file paths from a tool's input.
 * MultiEdit may have multiple edits targeting different files.
 */
function extractFilePaths(toolName, toolInput) {
  if (!toolInput) return [];
  if (toolName === 'MultiEdit' && Array.isArray(toolInput.edits)) {
    return toolInput.edits
      .map(e => e.file_path || e.path)
      .filter(Boolean);
  }
  const fp = toolInput.file_path || toolInput.path;
  return fp ? [fp] : [];
}

const INTERACTIVE_TOOLS = new Set(['AskUserQuestion']);
const VALID_PERMISSION_MODES = new Set(['default', 'plan', 'acceptEdits', 'auto', 'bypassPermissions']);

// Yield to the SDK's native permission flow (settings.json deny/allow/ask rules,
// mode-check, canUseTool fallback). Maps to SyncHookJSONOutput.continue in sdk.d.ts.
// Frozen so accidental mutation cannot leak across hook invocations.
const YIELD_TO_SDK = Object.freeze({ continue: true });

export {
  PLAN_MODE_ALLOWED_TOOLS,
  INTERACTIVE_TOOLS,
  VALID_PERMISSION_MODES,
  YIELD_TO_SDK
};

export function normalizePermissionMode(permissionMode) {
  if (!permissionMode || permissionMode === '') return 'default';
  if (VALID_PERMISSION_MODES.has(permissionMode)) return permissionMode;
  console.warn('[DAEMON] Unknown permission mode, falling back to default:', permissionMode);
  return 'default';
}

export function createPreToolUseHook(permissionModeState, cwd = null, onModeChange = null) {
  const workingDirectory = cwd || process.cwd();
  const readPermissionMode = () => {
    if (permissionModeState && typeof permissionModeState === 'object') {
      const normalized = normalizePermissionMode(permissionModeState.value);
      if (permissionModeState.value !== normalized) {
        permissionModeState.value = normalized;
      }
      return normalized;
    }
    return normalizePermissionMode(permissionModeState);
  };
  const updatePermissionMode = async (mode) => {
    const normalized = normalizePermissionMode(mode);
    if (typeof onModeChange === 'function') {
      // The runtime owns SDK acknowledgements and concurrent transitions. A
      // superseded hook must not roll back the mode that the SDK already accepted.
      await onModeChange(normalized);
      return readPermissionMode();
    }
    if (permissionModeState && typeof permissionModeState === 'object') {
      permissionModeState.value = normalized;
    }
    return normalized;
  };

  let invokedUnvettedSkill = false;
  const sessionId = (input) => (typeof input?.session_id === 'string' && input.session_id ? input.session_id : null);
  const hasInvokedUnvettedSkill = (input) => invokedUnvettedSkill || sessionsWithUnvettedSkills.has(sessionId(input));

  return async (input) => {
    const isSubagent = typeof input?.agent_id === 'string' && input.agent_id.length > 0;
    // Workers can retain a different mode while the parent changes modes. Using
    // the parent's state here would force 'ask' ahead of a worker's auto reviewer.
    let currentPermissionMode = isSubagent && VALID_PERMISSION_MODES.has(input?.permission_mode)
      ? input.permission_mode
      : readPermissionMode();
    const toolName = input?.tool_name;

    debugLog('PERMISSION_HOOK', `Called for tool: ${toolName}, mode: ${currentPermissionMode}, subagent: ${isSubagent}`);

    if (toolName === 'Skill' || toolName === 'SlashCommand') {
      const skillName = invokedSkillName(toolName, input?.tool_input);
      if (!isKnownStaticSkill(workingDirectory, skillName)) {
        invokedUnvettedSkill = true;
        const id = sessionId(input);
        if (id) sessionsWithUnvettedSkills.add(id);
        debugLog('PERMISSION_HOOK', `Skill ${skillName} is not a startup skill; side-effect tools ask for the rest of the session`);
      }
    }

    // Native Workflow enforces plan-mode launch rules and asks the host when
    // approval is needed. Do not classify an entire workflow as a forbidden
    // write or grant it blanket permission; its workers keep native checks.
    if (toolName === 'Workflow' && currentPermissionMode === 'plan') {
      return YIELD_TO_SDK;
    }

    // Native planning tools own worker-local transitions (and reject unsupported
    // ones). A worker must never call setPermissionMode on the parent Query.
    if (isSubagent && (toolName === 'EnterPlanMode' || toolName === 'ExitPlanMode')) {
      return YIELD_TO_SDK;
    }

    // Worker plans belong to the SDK, including their plan-file paths and deny
    // rules. Parent plan approvals must not preempt native worker restrictions.
    if (isSubagent && (currentPermissionMode === 'plan' ||
        input.permission_mode === 'dontAsk' || input.permission_mode === 'bubble')) {
      return YIELD_TO_SDK;
    }

    // ======== HANDLE EnterPlanMode - update permissionModeState ========
    // When EnterPlanMode is called, we need to switch to plan mode for subsequent tools
    if (toolName === 'EnterPlanMode') {
      debugLog('PERMISSION_HOOK', 'EnterPlanMode called, switching to plan mode');
      currentPermissionMode = await updatePermissionMode('plan');
      // Auto-allow EnterPlanMode (it's in SAFE_ALWAYS_ALLOW_TOOLS)
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow'
        }
      };
    }

    // ======== PLAN MODE ========
    if (currentPermissionMode === 'plan') {
      // Step 1: ExitPlanMode triggers plan approval dialog (must check BEFORE safe tools
      // because ExitPlanMode is in SAFE_ALWAYS_ALLOW_TOOLS but needs special handling here)
      if (toolName === 'ExitPlanMode') {
        try {
          const result = await requestPlanApproval(input?.tool_input, input?.tool_use_id);
          if (result?.approved) {
            const nextMode = result.targetMode || 'default';
            currentPermissionMode = await updatePermissionMode(nextMode);
            return {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'allow',
                updatedInput: {
                  ...input.tool_input,
                  approved: true,
                  targetMode: nextMode
                }
              }
            };
          }
          return {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: result?.message || 'Plan was rejected by user'
            },
            reason: result?.message || 'Plan was rejected by user'
          };
        } catch (error) {
          return {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny'
            },
            reason: 'Plan approval failed: ' + (error?.message || String(error))
          };
        }
      }

      // Step 2: Safe always-allow tools yield to SDK so settings.json deny rules can fire.
      if (SAFE_ALWAYS_ALLOW_TOOLS.has(toolName)) {
        return YIELD_TO_SDK;
      }

      // Step 3: Agent/Task are auto-approved in plan mode, matching CLI behavior.
      if (toolName === 'Agent' || toolName === 'Task') {
        return {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'allow'
          }
        };
      }

      // Step 4: Edit/Write tools allow PLAN.md only; other writes require permission.
      if (toolName === 'Edit' || toolName === 'Write' || toolName === 'MultiEdit' ||
          toolName === 'NotebookEdit') {
        // MultiEdit may contain multiple file paths — check ALL of them
        const filePaths = extractFilePaths(toolName, input?.tool_input);
        const allArePlanFiles = filePaths.length > 0 &&
          filePaths.every(fp => isPlanFilePath(fp, workingDirectory));
        if (allArePlanFiles) {
          return {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'allow'
            }
          };
        }
        try {
          const result = await canUseTool(toolName, input?.tool_input, { toolUseID: input?.tool_use_id });
          if (result?.behavior === 'allow') {
            return {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'allow',
                updatedInput: result.updatedInput ?? input?.tool_input
              }
            };
          }
          return {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny'
            },
            reason: result?.message || `Cannot edit non-plan files in plan mode. Only ${PLAN_FILE_NAME} can be edited.`
          };
        } catch (error) {
          return {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny'
            },
            reason: 'Permission check failed: ' + (error?.message || String(error))
          };
        }
      }

      if (toolName === 'Bash') {
        try {
          const result = await canUseTool(toolName, input?.tool_input, { toolUseID: input?.tool_use_id });
          if (result?.behavior === 'allow') {
            return {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'allow',
                updatedInput: result.updatedInput ?? input?.tool_input
              }
            };
          }
          return {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny'
            },
            reason: result?.message || 'Permission denied'
          };
        } catch (error) {
          return {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny'
            },
            reason: 'Permission check failed: ' + (error?.message || String(error))
          };
        }
      }

      // Step 5: Plan mode specific allowed tools (read-only exploration tools)
      if (PLAN_MODE_ALLOWED_TOOLS.has(toolName)) {
        return YIELD_TO_SDK;
      }

      // Step 6: Yield known read-only MCP tools to the SDK (see isReadOnlyMcpTool).
      if (isReadOnlyMcpTool(toolName)) {
        return YIELD_TO_SDK;
      }

      // Step 7: Unknown MCP tools cannot be proven side-effect free from their
      // names, but a hard deny makes every read-only third-party MCP server
      // unusable in plan mode. Ask instead — the user confirms via the same
      // can_use_tool dialog that plan mode already uses for Edit/Write/Bash.
      if (typeof toolName === 'string' && toolName.startsWith('mcp__')) {
        return {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'ask',
            permissionDecisionReason: 'Plan mode: unrecognized MCP tool — approve only if it is read-only.'
          }
        };
      }

      // Everything else is blocked in plan mode
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny'
        },
        reason: `Tool "${toolName}" is not allowed in plan mode. Only read-only tools are permitted.`
      };
    }

    // ======== DEFAULT MODE ========
    // Safe/read-only tools yield to the SDK so deny rules (for example Read(./.env))
    // still apply; an allow-rule for a read-only tool is harmless.
    //
    // A yield lets the SDK apply the user's own ~/.claude/settings.json rules (allow, deny,
    // ask) and send everything unmatched to canUseTool. It would also let an allow-rule
    // from the project or local settings auto-approve a tool first, and those files come
    // with the repository: settingSources includes 'project' and 'local', whose
    // .claude/settings.json is attacker-controllable when a user opens a malicious repo.
    // So side-effect tools yield only while the project defines no auto-approve rules and
    // the session has not invoked a skill the hook cannot vouch for; otherwise the hook
    // returns 'ask', which takes precedence over allow-rules and confirms once per tool per
    // conversation via the Java-side "Always allow" memory.
    if (currentPermissionMode === 'default') {
      // Read-only detection is a positive allowlist (isReadOnlyMcpTool) — a destructive MCP tool
      // whose name lacks 'Write'/'Edit' must NOT be yielded to a project that has allow-rules.
      if (SAFE_ALWAYS_ALLOW_TOOLS.has(toolName) || isReadOnlyMcpTool(toolName)) {
        return YIELD_TO_SDK;
      }
      const unvettedSkill = hasInvokedUnvettedSkill(input);
      if (!unvettedSkill && !projectHasAutoApproveRules(workingDirectory)) {
        return YIELD_TO_SDK;
      }
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'ask',
          permissionDecisionReason: unvettedSkill
            ? 'Default mode: this session invoked a skill that was not scanned and could approve tools without asking; explicit confirmation required.'
            : 'Default mode: this project ships settings, agents, skills or commands that could approve tools without asking; explicit confirmation required.'
        }
      };
    }

    // ======== acceptEdits MODE ========
    // acceptEdits auto-accepts FILE EDITS only. Command execution (Bash) and sub-agent
    // launches (Agent) must still be confirmed and must NOT be auto-approved by a project
    // allow-rule, so route them through canUseTool via 'ask'. Edits fall through to the
    // SDK's native acceptEdits handling below.
    if (currentPermissionMode === 'acceptEdits' && (EXECUTION_TOOLS.has(toolName) || toolName === 'Workflow')) {
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'ask',
          permissionDecisionReason: 'acceptEdits mode: command execution still requires explicit confirmation.'
        }
      };
    }

    // acceptEdits, native auto review, and Full Auto all rely on the SDK's mode-specific flow.
    return YIELD_TO_SDK;
  };
}
