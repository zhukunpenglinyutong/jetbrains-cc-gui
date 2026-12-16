/**
 * Session management service module.
 * Responsible for session persistence and history message management.
 */

import { existsSync, createReadStream, mkdirSync, appendFileSync, statSync, openSync, readSync, closeSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { randomUUID } from 'crypto';
import { createInterface } from 'readline';
import { getCodemossDir, getExistingClaudeProjectSessionFilePath } from '../../utils/path-utils.js';
import { selectConversationChain } from './conversation-chain.js';
import { extractTaskNotificationXml } from './task-notification-parser.js';

// Test seam: overrides the ledger DIRECTORY (same semantics as steer-ledger.js's
// __testing.setBaseDir, which the writer uses). Null means ~/.codemoss/steer-ledger.
let steerLedgerDirOverride = null;

const STEER_SESSION_ID_RE = /^[A-Za-z0-9._-]+$/;

/**
 * Synchronous view of a session's steer ledger. History builders are sync, so
 * they read the ledger file written by steer-ledger.js (appendSteer) directly
 * instead of using that module's async API. `has()` answers whether a CLI
 * attachment's source_uuid belongs to a steer injected this session.
 */
class SteerLedger extends Map {
  constructor(sessionId) {
    super();
    if (typeof sessionId !== 'string' || !STEER_SESSION_ID_RE.test(sessionId)) return;
    // Same directory the writer (steer-ledger.appendSteer) uses: the ledger dir
    // directly, defaulting to ~/.codemoss/steer-ledger.
    const root = steerLedgerDirOverride ?? join(getCodemossDir(), 'steer-ledger');
    const file = join(root, `${sessionId}.jsonl`);
    try {
      const text = readFileSync(file, 'utf8');
      for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const record = JSON.parse(trimmed);
          if (record && typeof record.steerUuid === 'string' && record.steerUuid) {
            this.set(record.steerUuid, typeof record.steerId === 'string' ? record.steerId : undefined);
          }
        } catch { /* ignore a torn line */ }
      }
    } catch (error) {
      // A missing ledger means "no steers this session" — the common case.
      if (error?.code !== 'ENOENT' && error?.code !== 'EISDIR') {
        // Other read errors are non-fatal too: history must still load.
      }
    }
  }
}

/** First string sessionId carried by a parsed transcript, or null. */
function sessionIdFromMessages(messages) {
  if (!Array.isArray(messages)) return null;
  for (const message of messages) {
    if (message && typeof message.sessionId === 'string' && message.sessionId) return message.sessionId;
  }
  return null;
}

/**
 * Rewrite a CLI-persisted steered `queued_command` attachment into the user row
 * the host can forward, so it survives history reload (review item R2-2).
 * Matching is strictly by source_uuid being present in the ledger — never by
 * prompt text and never by origin.kind. Content blocks are copied verbatim.
 */
export function rewriteSteeredQueuedCommand(msg, ledger) {
  // A late steer runs as an ordinary user turn whose UUID is the command
  // UUID. Preserve that distinction and match the live bubble even on reload.
  if (msg?.type === 'user') {
    const steerId = ledger?.get?.(msg.uuid);
    return steerId ? { ...msg, steerId, steered: false } : msg;
  }
  const attachment = msg?.attachment;
  if (msg?.type !== 'attachment' || !attachment || attachment.type !== 'queued_command') return msg;
  if (attachment.commandMode !== 'prompt') return msg;
  const sourceUuid = attachment.source_uuid;
  if (typeof sourceUuid !== 'string' || !sourceUuid) return msg;
  if (!ledger || typeof ledger.has !== 'function' || !ledger.has(sourceUuid)) return msg;

  const rewritten = {
    type: 'user',
    steered: true,
    message: { role: 'user', content: attachment.prompt },
  };
  const steerId = ledger.get?.(sourceUuid);
  if (steerId) rewritten.steerId = steerId;
  // Preserve the fields rewind/uuid-sync depend on, only when present.
  for (const field of ['uuid', 'parentUuid', 'timestamp']) {
    if (Object.prototype.hasOwnProperty.call(msg, field)) rewritten[field] = msg[field];
  }
  return rewritten;
}

/**
 * Write a JSON payload as a single stdout line and await the flush.
 *
 * `console.log` is fire-and-forget: for a piped stdout the underlying
 * `process.stdout.write` is asynchronous, and a large payload (the full
 * session history returned by getSession easily exceeds the libuv
 * high-water mark) gets queued in an internal buffer. Once the handler
 * returns, channel-manager.js sets `process.exitCode` and lets the process
 * exit naturally -- which can race ahead of the buffer draining and
 * truncate the JSON mid-stream, surfacing as `MalformedJsonException` on
 * the Java side. Awaiting the write callback guarantees the bytes reach
 * the OS pipe before the process is allowed to exit.
 */
function writeJsonResponse(payload) {
  return new Promise((resolve) => {
    process.stdout.write(JSON.stringify(payload) + '\n', 'utf8', resolve);
  });
}

/**
 * Append a message to the JSONL history file.
 * Adds necessary metadata fields to ensure compatibility with the history reader.
 */
export function persistJsonlMessage(sessionId, cwd, obj) {
  try {
    const sessionFile = getExistingClaudeProjectSessionFilePath(sessionId, cwd);
    const projectHistoryDir = dirname(sessionFile);
    mkdirSync(projectHistoryDir, { recursive: true });

    // Add necessary metadata fields to ensure compatibility with ClaudeHistoryReader
    const enrichedObj = {
      ...obj,
      uuid: randomUUID(),
      sessionId: sessionId,
      timestamp: new Date().toISOString()
    };

    appendFileSync(sessionFile, JSON.stringify(enrichedObj) + '\n', 'utf8');
    console.log('[PERSIST] Message saved to:', sessionFile);
  } catch (e) {
    console.error('[PERSIST_ERROR]', e.message);
  }
}

// Chunk size for the synchronous JSONL line reader below.
const JSONL_READ_CHUNK_BYTES = 8 * 1024 * 1024;

/**
 * Call `onLine` for every line of a JSONL file without materializing the whole
 * file as one string. Long-running sessions grow past V8's maximum string
 * length (~512 MiB, 0x1fffffe8 chars), and `readFileSync(file, 'utf8')` then
 * throws "Cannot create a string longer than 0x1fffffe8 characters", which
 * left such sessions impossible to reopen. Splitting on the 0x0A byte is
 * UTF-8 safe because that byte never occurs inside a multi-byte sequence.
 * The final line is reported even without a trailing newline, so a torn tail
 * still reaches the parser. Exported for tests.
 */
export function forEachJsonlLineSync(filePath, onLine, chunkBytes = JSONL_READ_CHUNK_BYTES) {
  const fd = openSync(filePath, 'r');
  try {
    const chunk = Buffer.allocUnsafe(chunkBytes);
    // Pieces of a line that spans chunk boundaries (copied: `chunk` is reused).
    let pending = [];
    let bytesRead;
    while ((bytesRead = readSync(fd, chunk, 0, chunkBytes, null)) > 0) {
      const view = chunk.subarray(0, bytesRead);
      let start = 0;
      let newline;
      while ((newline = view.indexOf(0x0a, start)) !== -1) {
        if (pending.length > 0) {
          pending.push(view.subarray(start, newline));
          onLine(Buffer.concat(pending).toString('utf8'));
          pending = [];
        } else {
          onLine(view.toString('utf8', start, newline));
        }
        start = newline + 1;
      }
      if (start < bytesRead) {
        pending.push(Buffer.from(view.subarray(start)));
      }
    }
    if (pending.length > 0) {
      onLine(Buffer.concat(pending).toString('utf8'));
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * Parse a JSONL session file into entries and report incomplete records.
 * Only a malformed tail signals a writer mid-append and makes the read
 * incomplete; a malformed line followed by valid ones is a stale artifact that
 * must not block history access forever (retries read the same static bytes).
 */
function parseJsonlFile(sessionFile) {
  const messages = [];
  const malformedLineNumbers = [];
  let lineNumber = 0;
  let lastNonBlankMalformed = false;
  forEachJsonlLineSync(sessionFile, (line) => {
    lineNumber += 1;
    if (!line.trim()) return;
    try {
      const message = JSON.parse(line);
      if (message !== null) messages.push(message);
      lastNonBlankMalformed = false;
    } catch {
      malformedLineNumbers.push(lineNumber);
      lastNonBlankMalformed = true;
    }
  });

  return {
    messages,
    malformedLineNumbers,
    malformedTail: lastNonBlankMalformed,
  };
}

function incompleteHistoryError() {
  return 'Session history is incomplete: the history file is still being written; keeping the live transcript intact';
}

// In-process retry for a torn JSONL tail (writer mid-append). Java does not
// retry on top of this: a second layer would only spawn another Node process to
// re-read the same bytes.
const HISTORY_READ_RETRIES = 3;
const HISTORY_READ_RETRY_DELAY_MS = 50;

function waitBeforeHistoryRetry() {
  const signal = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(signal, 0, 0, HISTORY_READ_RETRY_DELAY_MS);
}

/**
 * Read and parse a session transcript, retrying while its tail is torn.
 *
 * @param {string} sessionFile absolute path to the JSONL transcript
 * @param {boolean} allowBlockingRetry whether this caller may block its thread
 *   while the writer finishes. The one-shot `getSession` CLI runs on its own
 *   process and can wait; `loadSessionHistory` runs on the long-lived daemon's
 *   main thread, where a synchronous wait would stall every other session's
 *   streaming, so it takes whatever complete lines are on disk — the same
 *   partial-context behaviour it had before torn tails were detected at all.
 */
function readParsedHistory(sessionFile, allowBlockingRetry) {
  let parsed;
  for (let attempt = 0; attempt < HISTORY_READ_RETRIES; attempt += 1) {
    parsed = parseJsonlFile(sessionFile);
    const lastAttempt = attempt === HISTORY_READ_RETRIES - 1;
    if (!parsed.malformedTail || lastAttempt || !allowBlockingRetry) {
      return parsed;
    }
    waitBeforeHistoryRetry();
  }
  return parsed;
}

/**
 * Load session history messages (used to maintain context when resuming a session).
 * Returns an array of messages in the Anthropic Messages API format.
 */
export function loadSessionHistory(sessionId, cwd) {
  try {
    const sessionFile = getExistingClaudeProjectSessionFilePath(sessionId, cwd);

    if (!existsSync(sessionFile)) {
      return [];
    }

    // Rewind keeps dead branches on disk; only the parentUuid chain from the
    // newest leaf is the live conversation the API should see.
    // Keep the model context compact: the UI reader intentionally restores the
    // pre-compact transcript, but the API must rely on Claude's summary instead.
    // This runs on the daemon's main thread, so it never waits for the writer:
    // a partial transcript is the pre-existing behaviour here, and blocking would
    // stall every other session's streaming.
    const parsed = readParsedHistory(sessionFile, false);
    if (parsed.malformedLineNumbers.length > 0) {
      // Stale interior corruption: skipping keeps history usable instead of
      // failing forever on bytes that will never heal.
      console.warn('[LOAD_HISTORY_MALFORMED_LINES]', parsed.malformedLineNumbers.join(','));
    }
    const messages = selectConversationChain(
      parsed.messages,
      { includePreCompactHistory: false }
    )
      .filter(msg =>
        (msg.type === 'user' || msg.type === 'assistant') &&
        msg.message && msg.message.content)
      .map(msg => ({
        role: msg.type,
        content: msg.message.content
      }));

    // Exclude the last user message (since we already persisted the current user message before calling this function)
    if (messages.length > 0 && messages[messages.length - 1].role === 'user') {
      messages.pop();
    }

    return messages;
  } catch (e) {
    // Rethrow instead of the historical `return []`: a silently empty history
    // let a turn send without any context while still looking successful on the
    // UI. Failing the request surfaces the unreadable transcript instead.
    console.error('[LOAD_HISTORY_ERROR]', e.message);
    throw e;
  }
}

/**
 * Build the getSessionMessages response payload by reading a JSONL session
 * file. Exported (not just inlined) so the parse + carrier-rewrite logic is
 * unit-testable without going through process.stdout: the test only needs a
 * temp file, not an stdout spy. A missing file is reported separately from a
 * valid transcript that happens to contain no messages.
 */
export function buildSessionMessagesPayload(sessionFile) {
  if (!existsSync(sessionFile)) {
    return {
      success: false,
      missing: true,
      error: 'Session history file not found',
      messages: [],
    };
  }
  // getSession runs as a one-shot CLI process, so waiting for the writer here
  // costs nothing beyond this request and spares the UI a partial transcript.
  const parsed = readParsedHistory(sessionFile, true);
  if (parsed.malformedTail) {
    return {
      success: false,
      incomplete: true,
      error: incompleteHistoryError(),
      messages: [],
    };
  }
  if (parsed.malformedLineNumbers.length > 0) {
    console.warn('[SESSION_HISTORY_MALFORMED_LINES]', parsed.malformedLineNumbers.join(','));
  }
  const steerLedger = new SteerLedger(sessionIdFromMessages(parsed.messages));
  const messages = selectConversationChain(parsed.messages)
    // Drop the CLI's synthetic "[Request interrupted by user]" user rows.
    // They are turn-abort bookkeeping the CLI persists into the transcript,
    // not real user input: rendered in the chat they read as a phantom
    // message, and their uuid makes getLatestUserMessage return them as the
    // "latest user message", starving the rewind uuid-sync for the user's
    // real last message. The live stream never carries them (the daemon
    // consumes them inter-turn), so dropping them here keeps reloaded
    // history consistent with the live view.
    .filter(msg => !(msg.type === 'user' && isInterruptionMarker(msg)))
    // A background Agent's terminal report can land as a queued_command
    // attachment (type:"attachment") rather than a user message. Java's
    // MessageParser only forwards user/assistant rows, so the attachment row
    // would be dropped on history reload and the subagent card would stay
    // stuck on the launch ack text. Re-shape it into a user message whose
    // content is the task-notification XML - the same shape the user-message
    // carrier already has - so MessageParser forwards it and the frontend's
    // collectTaskEventsFromMessages recovers the report. User-message and
    // non-task-notification attachments pass through unchanged.
    .flatMap(msg => {
      if (msg.type === 'attachment' && extractTaskNotificationXml(msg) !== null) {
        return [{
          type: 'user',
          message: { role: 'user', content: extractTaskNotificationXml(msg) },
        }];
      }
      // Ledger-backed steer rewrite: a source_uuid we injected this session
      // becomes a user row so it survives reload. Matching is by uuid only.
      return [rewriteSteeredQueuedCommand(msg, steerLedger)];
    });

  return { success: true, messages };
}

/**
 * Get session history messages.
 * Reads from the ~/.claude/projects/ directory.
 * Writes the result as a single NDJSON line to stdout.
 */
export async function getSessionMessages(sessionId, cwd = null) {
  try {
    const sessionFile = resolveSessionFile(sessionId, cwd);
    await writeJsonResponse(buildSessionMessagesPayload(sessionFile));
  } catch (error) {
    console.error('[GET_SESSION_ERROR]', error.message);
    await writeJsonResponse({
      success: false,
      error: error.message
    });
  }
}

export async function getLatestUserMessage(sessionId, cwd = null) {
  try {
    const sessionFile = resolveSessionFile(sessionId, cwd);

    if (!existsSync(sessionFile)) {
      await writeJsonResponse({
        success: true,
        message: null
      });
      return;
    }

    // Read only the tail of the file for performance on large sessions
    const TAIL_BYTES = 32 * 1024;
    const stat = statSync(sessionFile);
    const startByte = Math.max(0, stat.size - TAIL_BYTES);

    let latestUserMessage = null;
    // True while the most recent non-blank line failed to parse. A valid line
    // clears it, so this ends up describing the LAST non-blank line alone — which
    // is exactly what a torn tail is. Same semantics as SubagentHistoryService's
    // readJsonl: only an unterminated tail means the writer is mid-append, while a
    // corrupted line followed by valid ones is stale damage the file will never
    // heal and must not block reads forever.
    let tailMalformed = false;
    const rl = createInterface({
      input: createReadStream(sessionFile, { encoding: 'utf8', start: startByte }),
      crlfDelay: Infinity
    });

    let firstLine = startByte > 0;
    for await (const line of rl) {
      // Skip potentially partial first line when reading from mid-file
      if (firstLine) { firstLine = false; continue; }
      if (!line.trim()) continue;
      try {
        const message = JSON.parse(line);
        tailMalformed = false;
        if (isUserTextMessage(message)) {
          latestUserMessage = message;
        }
      } catch {
        tailMalformed = true;
      }
    }

    if (tailMalformed) {
      await writeJsonResponse({
        success: false,
        incomplete: true,
        error: incompleteHistoryError(),
        message: null,
      });
      return;
    }

    await writeJsonResponse({
      success: true,
      message: latestUserMessage
    });
  } catch (error) {
    console.error('[GET_LATEST_USER_ERROR]', error.message);
    await writeJsonResponse({
      success: false,
      error: error.message
    });
  }
}

export function isUserTextMessage(message) {
  return Boolean(
    message &&
    message.type === 'user' &&
    typeof message.uuid === 'string' &&
    !isInterruptionMarker(message) &&
    extractTextContent(message)?.trim()
  );
}

/**
 * Detect the CLI's synthetic user rows for an aborted turn, matching the
 * transcript markers it persists: "[Request interrupted by user]" (stream
 * abort) and "[Request interrupted by user for tool use]" (tool-use abort).
 * Mirrors the filter Java's SessionLiteReader already applies.
 */
export function isInterruptionMarker(message) {
  if (!message || message.type !== 'user') {
    return false;
  }
  const text = extractTextContent(message);
  return typeof text === 'string' && text.startsWith('[Request interrupted');
}

export function extractTextContent(message) {
  const content = message?.message?.content;
  if (!content) {
    return '';
  }

  if (typeof content === 'string') {
    return content;
  }

  if (!Array.isArray(content)) {
    return '';
  }

  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function resolveSessionFile(sessionId, cwd = null) {
  if (!sessionId || /[\/\\]/.test(sessionId)) {
    throw new Error('Invalid session ID');
  }
  return getExistingClaudeProjectSessionFilePath(sessionId, cwd);
}

/**
 * A Claude "turn" is a contiguous block of messages starting with a user
 * message (the prompt) followed by any assistant/tool messages until the
 * next user message. Pagination is turn-based so a page boundary never
 * splits an assistant reply from its tool calls or a tool result from its
 * originating call.
 */
function isTurnStart(message) {
  const content = message?.message?.content;
  return Boolean(
    message &&
    message.type === 'user' &&
    typeof message.uuid === 'string' &&
    message.isSidechain !== true &&
    (!message.origin?.kind || message.origin.kind === 'human') &&
    !message.toolUseResult &&
    (typeof content === 'string' ? content.trim() && content !== '[tool_result]'
      : Array.isArray(content) && content.some(block => block?.type === 'image'
        || (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()))) &&
    message.isCompactSummary !== true &&
    message.isMeta !== true &&
    // A steered row is an insertion into the current turn, not a new turn
    // start; it must not become a rewind anchor (design §4 rewind decision).
    message.steered !== true &&
    !isInterruptionMarker(message) &&
    !/^\s*<(?:local-command-(?:caveat|std(?:out|err))|task-notification)>/.test(extractTextContent(message))
  );
}

// Preserve text block boundaries for the IDE context filter. Never index
// image bytes, tool payloads, or the rest of the transcript envelope.
function directoryPrompt(message, turn, span) {
  const content = message.message.content;
  return {
    turn, span, id: message.uuid,
    content: Array.isArray(content) ? content.flatMap(block => {
      if (block?.type === 'text' && typeof block.text === 'string') return [{ type: 'text', text: block.text }];
      return block?.type === 'image' ? [{ type: 'image' }] : [];
    }) : content,
  };
}

function isCompactCommandRecord(message) {
  const content = message.message?.content;
  // Structured input can carry editor context before the command record.
  const text = Array.isArray(content)
    ? content.findLast(block => block?.type === 'text' && typeof block.text === 'string')?.text
    : content;
  return typeof text === 'string'
    && /^<command-name>\/compact<\/command-name>\s*<command-message>compact<\/command-message>/.test(text.trimStart());
}

/** The trimmed value when it is a non-blank string, null otherwise. */
function trimmedText(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * Derive the CLI's display title for a session from its raw transcript rows,
 * mirroring the resume-picker priority (cli.js Se() over the lite-read
 * enrichment KhY): customTitle > aiTitle > summary > lastPrompt > firstPrompt.
 * Title records are metadata rows interleaved with the messages
 * ({"type":"custom-title"...}, {"type":"ai-title"...}, summary rows), so the
 * scan runs on the raw parse, before conversation-chain filtering drops them.
 * Later records of the same kind win, matching the CLI's last-write view.
 * The firstPrompt fallback skips isMeta rows and XML-wrapped CLI plumbing
 * (<command-name>/<local-command-caveat>), like the CLI's _hY scan.
 * Returns null when the transcript carries no title material; the frontend
 * then falls back to deriving a title from the loaded messages.
 */
export function extractSessionTitle(rows) {
  let customTitle = null;
  let aiTitle = null;
  let summary = null;
  let lastPrompt = null;
  let firstPrompt = null;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    if (row.type === 'custom-title') {
      customTitle = trimmedText(row.customTitle) ?? customTitle;
    } else if (row.type === 'ai-title') {
      aiTitle = trimmedText(row.aiTitle) ?? aiTitle;
    } else {
      summary = trimmedText(row.summary) ?? summary;
    }
    lastPrompt = trimmedText(row.lastPrompt) ?? lastPrompt;
    if (firstPrompt === null && isUserTextMessage(row) && !row.isMeta) {
      const text = extractTextContent(row).trim();
      // XML-wrapped rows (<command-name>/<local-command-caveat>) are CLI
      // plumbing, not user input; the CLI's own firstPrompt scan (_hY) skips
      // them, and the webview renders the derived title verbatim, so letting
      // them through would leak internal markup into the header.
      if (!text.startsWith('<')) {
        firstPrompt = text;
      }
    }
  }
  return customTitle || aiTitle || summary || lastPrompt || firstPrompt || null;
}

/**
 * Build a paginated getSessionMessages response.
 *
 * Returns the most recent `limit` turns when `beforeTurn` is omitted, or
 * the `limit` turns ending just before `beforeTurn` when provided. Turn
 * indices are 0-based over the *filtered* message list (interruption
 * markers removed). A turn starts at a prompt or at the reply after a
 * completed tool round trip, so one long agentic prompt spans several turns.
 *
 * Response shape:
 *   { success, messages, sessionTitle, fromTurn, toTurn, totalTurns, hasMore, cursorReset, directory? }
 * The initial page also indexes earlier prompts in the same conversation chain.
 * A direct seek uses beforeTurn = entry.turn + entry.span and limit = entry.span.
 *
 * cursorReset=true means the requested beforeTurn exceeds the current
 * history length (e.g. new messages arrived since the client computed its
 * cursor); the client should discard its cached history and reload from
 * scratch.
 *
 * A missing transcript is reported as `{success: false, missing: true}` —
 * the same contract as buildSessionMessagesPayload — so Java clears the
 * stale session ID instead of falling back to the full-history read.
 *
 * On any unexpected error the caller falls back to buildSessionMessagesPayload
 * (full history) so the user never sees an empty chat.
 */
export function buildSessionMessagesPagePayload(sessionFile, beforeTurn = null, limit = 30) {
  if (!existsSync(sessionFile)) {
    // Match the full-history contract so a pruned transcript retires its ID.
    return {
      success: false,
      missing: true,
      error: 'Session history file not found',
      messages: [],
    };
  }

  const parsed = parseJsonlFile(sessionFile);
  const sessionTitle = extractSessionTitle(parsed.messages);
  const steerLedger = new SteerLedger(sessionIdFromMessages(parsed.messages));
  const messages = selectConversationChain(parsed.messages)
    .filter(msg => !(msg.type === 'user' && isInterruptionMarker(msg)))
    .flatMap(msg => {
      if (msg.type === 'attachment' && extractTaskNotificationXml(msg) !== null) {
        return [{
          type: 'user',
          message: { role: 'user', content: extractTaskNotificationXml(msg) },
        }];
      }
      // Same ledger-backed steer rewrite as the full-history path (R2-2).
      return [rewriteSteeredQueuedCommand(msg, steerLedger)];
    });

  // Manual compact writes the boundary and summary ahead of the command.
  // Keep that group on one page so the card still has its stats and command.
  // An automatic compact stays with the turn that triggered it.
  // A new reply after tool results also starts a turn. The API answers only
  // after every result of its previous call, so a call and its result share a
  // page. Pages stay near the v0.6.9 size even when one prompt runs hundreds of tools.
  const turns = [];
  const promptStarts = [];
  let currentTurn = [];
  let started = false;
  let awaitingCompactCommand = false;
  let afterToolResult = false;
  let replyId;
  for (const msg of messages) {
    const manualBoundary = msg.type === 'system' && msg.subtype === 'compact_boundary'
      && msg.compactMetadata?.trigger === 'manual';
    const userTurn = isTurnStart(msg);
    const continuingCompact = awaitingCompactCommand && userTurn && isCompactCommandRecord(msg);
    const promptStart = manualBoundary || (userTurn && !continuingCompact);
    // Blocks of one streamed reply can surround a fast tool result; keep them together.
    const toolRoundTrip = started && afterToolResult && msg.type === 'assistant'
      && (!msg.message?.id || msg.message.id !== replyId);
    if (promptStart || toolRoundTrip) {
      if (started) {
        turns.push(currentTurn);
        currentTurn = [];
      }
      if (promptStart) {
        promptStarts.push(turns.length);
      }
      started = true;
    }
    if (manualBoundary || userTurn) {
      awaitingCompactCommand = manualBoundary;
    }
    if (msg.type === 'assistant') {
      afterToolResult = false;
      replyId = msg.message?.id;
    } else if (promptStart) {
      afterToolResult = false;
    } else if (msg.type === 'user' && Array.isArray(msg.message?.content)
      && msg.message.content.some(block => block?.type === 'tool_result')) {
      afterToolResult = true;
    }
    currentTurn.push(msg);
  }
  if (started) {
    turns.push(currentTurn);
  }

  const totalTurns = turns.length;

  // Validate cursor
  let effectiveBeforeTurn = beforeTurn;
  let cursorReset = false;
  if (effectiveBeforeTurn !== null && (effectiveBeforeTurn < 0 || effectiveBeforeTurn > totalTurns)) {
    cursorReset = true;
    effectiveBeforeTurn = null; // fall back to latest page
  }

  let fromTurn;
  let toTurn;
  if (effectiveBeforeTurn === null) {
    // Latest page
    toTurn = totalTurns;
    fromTurn = Math.max(0, toTurn - limit);
  } else {
    // Earlier page
    toTurn = effectiveBeforeTurn;
    fromTurn = Math.max(0, toTurn - limit);
  }

  const pageTurns = turns.slice(fromTurn, toTurn);
  // A metadata-only transcript can still be displayed, but has no prompt to count.
  const pageMessages = !started && effectiveBeforeTurn === null ? messages : pageTurns.flat();
  const directory = [];
  if (effectiveBeforeTurn === null) {
    promptStarts.forEach((turn, index) => {
      const prompt = turn < fromTurn && turns[turn].find(isTurnStart);
      if (prompt) directory.push(directoryPrompt(prompt, turn, (promptStarts[index + 1] ?? totalTurns) - turn));
    });
  }

  return {
    success: true,
    messages: pageMessages,
    ...(directory.length ? { directory } : {}),
    sessionTitle,
    fromTurn,
    toTurn,
    totalTurns,
    hasMore: fromTurn > 0,
    cursorReset,
  };
}

/**
 * Get a paginated slice of session history messages.
 * Writes the result as a single NDJSON line to stdout.
 */
export async function getSessionMessagesPage(sessionId, cwd = null, beforeTurn = null, limit = 30) {
  try {
    const sessionFile = resolveSessionFile(sessionId, cwd);
    await writeJsonResponse(buildSessionMessagesPagePayload(sessionFile, beforeTurn, limit));
  } catch (error) {
    console.error('[GET_SESSION_PAGE_ERROR]', error.message);
    await writeJsonResponse({
      success: false,
      error: error.message
    });
  }
}

/**
 * Test seam for the steer ledger DIRECTORY — same semantics as
 * steer-ledger.js's __testing.setBaseDir (the writer). Pass null to restore
 * ~/.codemoss/steer-ledger.
 */
export function __setSteerLedgerBaseDir(ledgerDir) {
  steerLedgerDirOverride = typeof ledgerDir === 'string' && ledgerDir ? ledgerDir : null;
}
