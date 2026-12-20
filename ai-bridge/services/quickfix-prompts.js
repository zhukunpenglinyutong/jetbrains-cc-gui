/**
 * Quick Fix prompt building module.
 */
import { getWindowsPathConstraint } from '../utils/prompt-utils.js';

/**
 * Build an enhanced IDE context system prompt (for Quick Fix).
 * Includes PSI, Lombok, error diagnostics and other in-depth analysis.
 */
function buildEnhancedIDEContextPrompt(openedFiles, agentPrompt = null) {
    let prompt = '';

    if (agentPrompt && typeof agentPrompt === 'string' && agentPrompt.trim() !== '') {
        prompt += '\n\n## Agent Role and Instructions\n\n';
        prompt += 'You are acting as a specialized agent with the following role and instructions:\n\n';
        prompt += agentPrompt.trim();
        prompt += '\n\n**IMPORTANT**: Follow the above role and instructions throughout this conversation.\n';
        prompt += '\n---\n';
    }

    prompt += getWindowsPathConstraint();

    if (!openedFiles || typeof openedFiles !== 'object') {
        return prompt;
    }

    const { active, selection, others, scope, references, classHierarchy, fields, annotations, methodCalls, imports, errors, comments, package: packageName, inspections, highlights, quickFixes, injectedLanguages } = openedFiles;
    const hasActive = active && active.trim() !== '';
    const hasSelection = selection && selection.selectedText;

    prompt += '\n\n## User\'s Current IDE Context\n\n';
    prompt += 'The user is working in an IDE. Below is their current workspace context.\n\n';

    // Context Priority Rules
    prompt += '**Context Priority Rules**:\n';
    prompt += '1. If code is selected → That specific code is the PRIMARY SUBJECT\n';
    prompt += '2. If no code is selected → The currently active file is the PRIMARY SUBJECT\n';
    prompt += '3. PSI semantic context → Use this to understand code structure and relationships\n\n';

    // Package Info
    if (packageName) {
        prompt += `**Package**: \`${packageName}\`\n\n`;
    }

    // Currently Active File
    if (hasActive) {
        prompt += '### Currently Active File\n\n';
        prompt += `**File**: \`${active}\`\n\n`;

        // PSI Scope
        if (scope) {
            if (scope.method) {
                prompt += `- **Method**: \`${scope.method}\`\n`;
                if (scope.methodSignature) prompt += `  - Signature: \`${scope.methodSignature}\`\n`;
            }
            if (scope.class) prompt += `- **Class**: \`${scope.class}\`\n`;
            prompt += '\n';
        }

        // Focused Code Context
        if (openedFiles.selectedFunctions && openedFiles.selectedFunctions.length > 0) {
            prompt += '### Focused Code Context\n';
            openedFiles.selectedFunctions.forEach(func => {
                prompt += `#### Method: \`${func.name}\`\n`;
                prompt += `- **Location**: Lines ${func.startLine}-${func.endLine}\n`;
                prompt += '```java\n';
                prompt += func.content;
                prompt += '\n```\n\n';
            });
        } else if (openedFiles.currentWindow && openedFiles.currentWindow.content) {
            const win = openedFiles.currentWindow;
            prompt += `#### Code View (Lines ${win.startLine}-${win.endLine})\n`;
            prompt += '```java\n';
            prompt += win.content;
            prompt += '\n```\n\n';
        }

        // Lombok Detection
        const usesLombok = (annotations && annotations.some(a => (typeof a === 'string' && a.toLowerCase().includes('lombok'))));
        if (usesLombok) {
            prompt += '> **INFO**: Lombok detected. Assume all getters/setters/constructors are available.\n\n';
        }

        if (hasSelection) {
            prompt += `**User has selected lines ${selection.startLine}-${selection.endLine}**. This is the focus:\n\n`;
            prompt += '```\n';
            prompt += selection.selectedText;
            prompt += '\n```\n\n';
        }
    }

    // Inspections, Highlights, Errors
    if (inspections && inspections.length > 0) {
        prompt += '#### Code Inspections\n';
        inspections.forEach(insp => {
            prompt += `- ${insp.inspection} (${insp.severity}): ${insp.description}\n`;
        });
        prompt += '\n';
    }

    if (highlights && highlights.length > 0) {
        prompt += '#### Editor Highlights\n';
        highlights.forEach(hl => {
            prompt += `- Line ${hl.line} (${hl.severity}): ${hl.description}\n`;
        });
        prompt += '\n';
    }

    return prompt;
}

/**
 * Build the Quick Fix system prompt.
 */
export function buildQuickFixPrompt(openedFiles, userPrompt) {
    let prompt = buildEnhancedIDEContextPrompt(openedFiles);

    prompt += '\n\n## QUICK FIX INSTRUCTIONS\n\n';
    prompt += 'You are in QUICK FIX mode. The user wants to specifically fix or improve the code at their cursor or selection.\n';
    prompt += `User's Request: "${userPrompt}"\n\n`;

    prompt += '### YOUR CORE TASK:\n';
    prompt += '1. Analyze the provided context perfectly.\n';
    // QuickFixService applies the returned block to the original range.
    const replacement = openedFiles?.selection?.selectedText
        ? 'only the replacement for the selected text, preserving its indentation and excluding surrounding code'
        : 'the full updated content of the active file';
    prompt += `2. **FORMAT REQUIREMENT**: Provide ${replacement} in a single fenced code block with the language specified (e.g., \`\`\`java). The IDE will use this block for the diff.\n`;
    prompt += '3. Start your response with a brief explanation of what you fixed, followed by the code block.\n';

    return prompt;
}
