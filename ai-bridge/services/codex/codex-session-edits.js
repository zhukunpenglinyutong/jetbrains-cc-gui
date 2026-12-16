import { readNativeHistoryPage } from './codex-native-history.js';
import { isMcpInvocation, projectCodexItemMessages } from './codex-item-projection.js';

const nativeEditTypes = new Set(['fileChange', 'file_change']);
const toolTypes = new Set(['mcpToolCall', 'mcp_tool_call', 'dynamicToolCall']);

// Limit the file-only response to the tools understood by the webview's FILE_MODIFY_TOOL_NAMES.
const fileTools = new Set([
  'apply_patch', 'file_change', 'create_new_file', 'replace_text_in_file', 'write', 'write_file',
  'edit', 'edit_file', 'replace_file_content', 'multi_replace_file_content', 'replace_string',
  'write_to_file', 'notebookedit', 'create_file', 'multiedit', 'search_replace', 'searchreplace', 'str_replace', 'strreplace',
]);

function editEntries(messages) {
  const entries = new Map();
  for (const [index, raw] of messages.entries()) {
    if (raw.type !== 'assistant') continue;
    if (nativeEditTypes.has(raw.codexItemType)) {
      entries.set(raw.uuid ?? Symbol(), [raw]);
      continue;
    }
    if (!toolTypes.has(raw.codexItemType) || !raw.uuid) continue;
    // Replace the call and receipt together. A newer failed or pending snapshot
    // must also invalidate an earlier success on an overlapping page.
    entries.set(raw.uuid, []);
    const call = raw.message.content[0];
    if (!isMcpInvocation(call.name, call.input)) continue;
    const name = call.name.toLowerCase().trim().replace(/^(?:tools|functions|collaboration)\./, '')
      .replace(/^mcp__.+?__/, '').replace(/[\s-]+/g, '_');
    const args = typeof call.input.server === 'string' ? call.input.arguments : call.input;
    if (!fileTools.has(name) || args?.dryRun === true) continue;
    const receipt = messages[index + 1];
    const result = receipt?.message?.content?.[0];
    if (receipt?.uuid !== `${raw.uuid}:result` || receipt.codexItemType !== raw.codexItemType || result?.type !== 'tool_result'
      || result.tool_use_id !== call.id || result.is_error !== false) continue;
    // The ledger needs success evidence, never the tool's text or images.
    entries.set(raw.uuid, [raw, { ...receipt, message: { ...receipt.message, content: [{ ...result, content: '' }] } }]);
  }
  return entries;
}

/** Apply the same receipt rules to the full-thread and paginated history APIs. */
export function projectThreadFileChanges(thread) {
  const messages = (thread?.turns ?? []).flatMap(turn => (turn.items ?? [])
    .filter(item => nativeEditTypes.has(item.type ?? item.itemType) || toolTypes.has(item.type ?? item.itemType))
    .flatMap(item => projectCodexItemMessages(item, { threadId: thread.id, turnId: turn.id, authoritative: true })));
  return [...editEntries(messages).values()].flat();
}

/** Read every native edit without hydrating a writer or returning other transcripts. */
export async function readCodexSessionEdits(read, { threadId, timeoutMs = 110_000 } = {}) {
  let expired = false;
  let timer;
  const timeoutError = new Error('Native session edits timed out');
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => { expired = true; reject(timeoutError); }, timeoutMs);
  });
  const guardedRead = async (method, params) => {
    if (expired) throw timeoutError;
    const response = await read(method, params);
    if (expired) throw timeoutError;
    return response;
  };
  const collect = async () => {
    const pages = [];
    const seen = new Set();
    let cursor = null;
    let readMode = 'paged';
    let thread;
    do {
      const page = await readNativeHistoryPage(guardedRead, { threadId, cursor, readMode });
      thread ??= { id: page.thread.id, ...(page.thread.name ? { name: page.thread.name } : {}) };
      pages.push(editEntries(page.messages.map(message => message.raw)));
      readMode = page.readMode;
      cursor = page.cursor;
      if (cursor != null) {
        if (seen.has(cursor)) throw new Error('Native session edits repeated their history cursor');
        seen.add(cursor);
      } else if (!page.complete) {
        throw new Error('Native session edits received incomplete history without a cursor');
      }
    } while (cursor != null);
    // Pages arrive newest first; display edits chronologically and let newer snapshots win overlaps.
    const edits = new Map();
    for (const page of pages.reverse()) {
      for (const [id, messages] of page) edits.set(id, messages);
    }
    return { thread, fileChangeMessages: [...edits.values()].flat() };
  };
  try {
    return await Promise.race([collect(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
