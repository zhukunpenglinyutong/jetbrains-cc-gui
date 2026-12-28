// Decode stored agy steps without opening a conversation database or starting the CLI.
import { hasDisplayableGeminiUsage, readGeminiUsageFields, STORED_USAGE_DEFAULTS } from './step-usage.js';

// The CLI wraps a checkpoint summary in this element; the webview wants plain Markdown.
const COMPACT_SUMMARY_OPEN = '<summary>';
const COMPACT_SUMMARY_CLOSE = '</summary>';

function readVarint(buf, offset) {
  let result = 0;
  let shift = 0;
  let i = offset;
  while (i < buf.length) {
    const b = buf[i++];
    result += (b & 0x7f) * (2 ** shift);
    if ((b & 0x80) === 0) {
      return { value: result, end: i };
    }
    shift += 7;
    if (shift > 63) return null;
  }
  return null;
}

function lengthEndsWalk(len, offset, limit) {
  return !Number.isSafeInteger(len) || len < 0 || offset + len > limit;
}

function skipVarint(buf, offset) {
  let i = offset;
  while (i < buf.length && (buf[i] & 0x80) !== 0) {
    i++;
  }
  if (i >= buf.length) return null;
  return i + 1;
}

/**
 * Extract agent display text from step_payload protobuf.
 * Walks the protobuf the way ProtoFields does: field 20 wire 2 contains
 * length-delimited field 1 (assistant prose).
 * Returns the first non-empty valid UTF-8 field 1 text, or null.
 * Ignores field 3 (thinking), field 8 (duplicate), and field 14.
 * @param {Uint8Array|Buffer} payload
 * @returns {string|null}
 */
export function agentDisplayText(payload) {
  if (!payload || !(payload instanceof Uint8Array || Buffer.isBuffer(payload))) {
    return null;
  }
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  if (buf.length === 0) return null;

  const field20Blobs = [];
  let i = 0;
  try {
    while (i < buf.length) {
      const tagRes = readVarint(buf, i);
      if (!tagRes) break;
      i = tagRes.end;
      const tag = tagRes.value;
      const field = Math.floor(tag / 8);
      const wire = tag & 0x7;
      if (field <= 0) break;

      if (wire === 0) {
        const next = skipVarint(buf, i);
        if (next === null) break;
        i = next;
      } else if (wire === 2) {
        const lenRes = readVarint(buf, i);
        if (!lenRes) break;
        i = lenRes.end;
        const len = lenRes.value;
        if (lengthEndsWalk(len, i, buf.length)) break;
        if (field === 20) {
          field20Blobs.push(buf.subarray(i, i + len));
        }
        i += len;
      } else if (wire === 1) {
        if (i + 8 > buf.length) break;
        i += 8;
      } else if (wire === 5) {
        if (i + 4 > buf.length) break;
        i += 4;
      } else {
        break;
      }
    }
  } catch {
    // Truncated or malformed outer payload — keep whatever parsed cleanly.
  }

  const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

  for (const blob of field20Blobs) {
    let j = 0;
    try {
      while (j < blob.length) {
        const tagRes = readVarint(blob, j);
        if (!tagRes) break;
        j = tagRes.end;
        const tag = tagRes.value;
        const field = Math.floor(tag / 8);
        const wire = tag & 0x7;
        if (field <= 0) break;

        if (wire === 0) {
          const next = skipVarint(blob, j);
          if (next === null) break;
          j = next;
        } else if (wire === 2) {
          const lenRes = readVarint(blob, j);
          if (!lenRes) break;
          j = lenRes.end;
          const len = lenRes.value;
          if (lengthEndsWalk(len, j, blob.length)) break;
          if (field === 1) {
            if (len > 0) {
              try {
                const text = utf8Decoder.decode(blob.subarray(j, j + len));
                if (text.length > 0) {
                  return text;
                }
              } catch {
                // Invalid UTF-8: skip this value and keep scanning the blob.
                j += len;
                continue;
              }
            }
            // Skip empty field 1 blobs and look at the next field-20 blob
            break;
          }
          j += len;
        } else if (wire === 1) {
          if (j + 8 > blob.length) break;
          j += 8;
        } else if (wire === 5) {
          if (j + 4 > blob.length) break;
          j += 4;
        } else {
          break;
        }
      }
    } catch {
      // Truncated inner blob
    }
  }

  return null;
}

function walkLengthDelimited(buf, onField) {
  let i = 0;
  while (i < buf.length) {
    const tagRes = readVarint(buf, i);
    if (!tagRes) return;
    i = tagRes.end;
    const field = Math.floor(tagRes.value / 8);
    const wire = tagRes.value & 0x7;
    if (field <= 0) return;
    if (wire === 0) {
      const next = skipVarint(buf, i);
      if (next === null) return;
      i = next;
    } else if (wire === 2) {
      const lenRes = readVarint(buf, i);
      if (!lenRes) return;
      i = lenRes.end;
      const len = lenRes.value;
      if (lengthEndsWalk(len, i, buf.length)) return;
      if (onField(field, buf.subarray(i, i + len))) return;
      i += len;
    } else if (wire === 1) {
      if (i + 8 > buf.length) return;
      i += 8;
    } else if (wire === 5) {
      if (i + 4 > buf.length) return;
      i += 4;
    } else {
      return;
    }
  }
}

/**
 * Short narrations stored in protobuf field 20.3.
 * agy 1.4.11 keeps these in the conversation DB and does not stream them.
 * Empty and invalid UTF-8 values are skipped. This is not the answer:
 * {@link agentDisplayText} still returns only field 1.
 * @param {Uint8Array|Buffer} payload
 * @returns {string[]}
 */
export function agentThinkingSummaries(payload) {
  if (!payload || !(payload instanceof Uint8Array || Buffer.isBuffer(payload))) {
    return [];
  }
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  if (buf.length === 0) return [];
  const summaries = [];
  const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
  try {
    walkLengthDelimited(buf, (field, blob) => {
      if (field !== 20) return false;
      walkLengthDelimited(blob, (innerField, inner) => {
        if (innerField !== 3 || inner.length === 0) return false;
        try {
          const text = utf8Decoder.decode(inner);
          if (text.length > 0) summaries.push(text);
        } catch {
          // Invalid UTF-8: skip this value and keep scanning.
        }
        return false;
      });
      return false;
    });
  } catch {
    // Truncated or malformed payload — keep whatever parsed cleanly.
  }
  return summaries;
}

/**
 * Summary body of a CHECKPOINT step payload: field 30 is the checkpoint record and
 * 30.5 its summary, wrapped in the `<summary>` element the terminal renders as a
 * card. The wrapper is stripped because the webview renders the body as Markdown,
 * where a bare `<summary>` line would read as markup.
 * @param {Uint8Array|Buffer} payload
 * @returns {string} summary body, or '' when the payload carries none
 */
export function checkpointSummaryText(payload) {
  if (!payload || !(payload instanceof Uint8Array || Buffer.isBuffer(payload))) {
    return '';
  }
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  if (buf.length === 0) return '';
  let summary = '';
  try {
    walkLengthDelimited(buf, (field, blob) => {
      if (field !== 30) return false;
      walkLengthDelimited(blob, (innerField, innerBlob) => {
        if (innerField !== 5) return false;
        summary = decodeUtf8Text(innerBlob);
        return true;
      });
      return true;
    });
  } catch {
    return '';
  }
  if (!summary) return '';
  let body = summary.trim();
  if (body.startsWith(COMPACT_SUMMARY_OPEN)) {
    body = body.slice(COMPACT_SUMMARY_OPEN.length);
    // The wrapper closes before any trailing text, so drop its last close tag only.
    const close = body.lastIndexOf(COMPACT_SUMMARY_CLOSE);
    if (close >= 0) body = body.slice(0, close) + body.slice(close + COMPACT_SUMMARY_CLOSE.length);
  }
  return body.trim();
}

/**
 * Field 5.1 is the checkpoint's own timestamp (seconds 1, nanos 2) — the only
 * clock the payload carries.
 * @param {Uint8Array|Buffer} payload
 * @returns {number|null} epoch milliseconds, or null when unusable
 */
export function checkpointTimestampMs(payload) {
  if (!payload || !(payload instanceof Uint8Array || Buffer.isBuffer(payload))) {
    return null;
  }
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const nested = (blob, field, onMatch) => {
    if (!blob) return null;
    let found = null;
    try {
      walkLengthDelimited(blob, (candidate, value) => {
        if (candidate !== field) return false;
        found = value;
        return true;
      });
    } catch {
      return null;
    }
    return found ? onMatch(found) : null;
  };
  const stampBlob = nested(buf, 5, (stepBlob) => nested(stepBlob, 1, (stamp) => stamp));
  return stampBlob ? timestampMs(stampBlob) : null;
}

function timestampMs(stampBlob) {
  let seconds = 0;
  let nanos = 0;
  let i = 0;
  while (i < stampBlob.length) {
    const tagRes = readVarint(stampBlob, i);
    if (!tagRes) break;
    i = tagRes.end;
    const field = Math.floor(tagRes.value / 8);
    const wire = tagRes.value & 0x7;
    if (wire !== 0) break;
    const valRes = readVarint(stampBlob, i);
    if (!valRes) break;
    i = valRes.end;
    if (field === 1) seconds = valRes.value;
    else if (field === 2) nanos = valRes.value;
  }
  if (!seconds) return null;
  return seconds * 1000 + Math.floor(nanos / 1e6);
}

/**
 * Extract single-step token usage from a `steps.metadata` protobuf blob.
 * Field 9 (`ModelUsageStats`) holds per-call figures:
 *   field 2: input_tokens (varint)
 *   field 3: output_tokens (varint)
 *   field 4: cache_write_tokens (varint -> cache_creation_input_tokens)
 *   field 5: cache_read_tokens (varint -> cache_read_input_tokens)
 *   field 9: thinking_output_tokens (varint -> thinking_tokens)
 * @param {Uint8Array|Buffer} payload
 * @returns {Record<string, number>|null}
 */
export function agentStepUsage(payload) {
  const usage = readStoredAgentUsageFields(payload);
  return hasDisplayableGeminiUsage(usage) ? { ...STORED_USAGE_DEFAULTS, ...usage } : null;
}

export function readStoredAgentUsageFields(payload) {
  if (!payload || !(payload instanceof Uint8Array || Buffer.isBuffer(payload))) {
    return null;
  }
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  if (buf.length === 0) return null;
  let usageBlob = null;
  try {
    walkLengthDelimited(buf, (field, blob) => {
      if (field === 9 && blob.length > 0) {
        usageBlob = blob;
        return true;
      }
      return false;
    });
  } catch {
    return null;
  }
  if (!usageBlob) return null;

  const varints = {};
  let i = 0;
  try {
    while (i < usageBlob.length) {
      const tagRes = readVarint(usageBlob, i);
      if (!tagRes) break;
      i = tagRes.end;
      const field = Math.floor(tagRes.value / 8);
      const wire = tagRes.value & 0x7;
      if (field <= 0) break;
      if (wire === 0) {
        const valRes = readVarint(usageBlob, i);
        if (!valRes) break;
        i = valRes.end;
        varints[field] = valRes.value;
      } else if (wire === 2) {
        const lenRes = readVarint(usageBlob, i);
        if (!lenRes) break;
        i = lenRes.end;
        if (lengthEndsWalk(lenRes.value, i, usageBlob.length)) break;
        i += lenRes.value;
      } else if (wire === 1) {
        if (i + 8 > usageBlob.length) break;
        i += 8;
      } else if (wire === 5) {
        if (i + 4 > usageBlob.length) break;
        i += 4;
      } else {
        break;
      }
    }
  } catch {
    // Keep whatever parsed cleanly
  }

  const rawUsage = {
    input_tokens: varints[2],
    output_tokens: varints[3],
    cache_creation_input_tokens: varints[4],
    cache_read_tokens: varints[5],
    thinking_tokens: varints[9],
  };
  return readGeminiUsageFields(rawUsage);
}

function decodeUtf8Text(buf) {
  if (!buf || buf.length === 0) return '';
  try {
    return Buffer.from(buf).toString('utf8');
  } catch {
    return '';
  }
}

/**
 * Decode a single protobuf `callBlob` (`field 1` callId, `field 2` tool name,
 * `field 3` JSON arguments) from either a `step_type=15` agent step (`20.7`)
 * or a `step_type=132` tool step (`5.4`).
 * @param {Uint8Array|Buffer} blob
 * @returns {{ callId: string, name: string, input: Record<string, unknown> }|null}
 */
export function extractToolCallFromBlob(blob) {
  if (!blob || !(blob instanceof Uint8Array || Buffer.isBuffer(blob))) {
    return null;
  }
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob);
  if (buf.length === 0) return null;
  let callId = '';
  let name = '';
  let argsJson = '';
  try {
    walkLengthDelimited(buf, (field, valueBlob) => {
      if (field === 1 && !callId) {
        callId = decodeUtf8Text(valueBlob).trim();
      } else if (field === 2 && !name) {
        name = decodeUtf8Text(valueBlob).trim();
      } else if (field === 3 && !argsJson) {
        argsJson = decodeUtf8Text(valueBlob);
      }
      return false;
    });
  } catch {
    return null;
  }
  if (!name) return null;
  let input = {};
  if (argsJson && argsJson.trim()) {
    try {
      const parsed = JSON.parse(argsJson);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        input = parsed;
      }
    } catch {
      // Malformed or partial JSON keeps empty parameters safely
    }
  }
  return { callId, name, input };
}

/**
 * Extract tool calls carried inside a stored `steps.step_payload` protobuf blob.
 * - `step_type = 132` (TOOL): `field 5 -> field 4 -> callBlob`
 * - `step_type = 15` (AGENT): `field 20 -> repeated field 7 -> callBlob`
 * @param {number} stepType
 * @param {Uint8Array|Buffer} payload
 * @returns {Array<{ callId: string, name: string, input: Record<string, unknown> }>}
 */
export function extractStepToolCalls(stepType, payload) {
  if (!payload || !(payload instanceof Uint8Array || Buffer.isBuffer(payload))) {
    return [];
  }
  if (stepType !== 15 && stepType !== 132) return [];
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  if (buf.length === 0) return [];
  const calls = [];
  try {
    if (stepType === 132) {
      walkLengthDelimited(buf, (field, blob) => {
        if (field !== 5) return false;
        let found = false;
        walkLengthDelimited(blob, (innerField, callBlob) => {
          if (innerField !== 4) return false;
          const call = extractToolCallFromBlob(callBlob);
          if (call) {
            calls.push(call);
            found = true;
            return true;
          }
          return false;
        });
        return found;
      });
    } else {
      walkLengthDelimited(buf, (field, blob) => {
        if (field !== 20) return false;
        walkLengthDelimited(blob, (innerField, callBlob) => {
          if (innerField !== 7) return false;
          const call = extractToolCallFromBlob(callBlob);
          if (call) calls.push(call);
          return false;
        });
        return false;
      });
    }
  } catch {
    // Keep whatever parsed cleanly
  }
  return calls;
}

/** Only TaskDetails identifies a background job. A wait threshold alone does not. */
export function decodeBackgroundTask(details, payload, callIds) {
  if (!(details instanceof Uint8Array)) return null;
  const call = extractStepToolCalls(132, payload)[0];
  if (callIds && !callIds.has(call?.callId)) return null;
  let taskId = '';
  let description = '';
  let title = '';
  let startedAt;
  walkLengthDelimited(details, (field, bytes) => {
    if (field === 1) taskId = decodeUtf8Text(bytes);
    if (field === 4) description = decodeUtf8Text(bytes);
    if (field === 7) title = decodeUtf8Text(bytes);
    if (field === 8) startedAt = timestampMs(bytes) ?? undefined;
  });
  if (!taskId) return null;
  const summary = call?.input.toolSummary;
  return {
    task_id: taskId,
    task_type: call?.name || 'task',
    description: title || (typeof summary === 'string' && summary.trim()) || description || taskId,
    started_at: startedAt,
  };
}

function consumesEntireProtobufMessage(buf) {
  let i = 0;
  try {
    while (i < buf.length) {
      const tagRes = readVarint(buf, i);
      if (!tagRes) return false;
      i = tagRes.end;
      const field = Math.floor(tagRes.value / 8);
      const wire = tagRes.value & 0x7;
      if (field <= 0) return false;
      if (wire === 0) {
        const next = skipVarint(buf, i);
        if (next === null) return false;
        i = next;
      } else if (wire === 1) {
        if (i + 8 > buf.length) return false;
        i += 8;
      } else if (wire === 2) {
        const lenRes = readVarint(buf, i);
        if (!lenRes) return false;
        i = lenRes.end;
        if (lengthEndsWalk(lenRes.value, i, buf.length)) return false;
        i += lenRes.value;
      } else if (wire === 5) {
        if (i + 4 > buf.length) return false;
        i += 4;
      } else {
        return false;
      }
    }
    return i === buf.length;
  } catch {
    return false;
  }
}

function isPrintableUtf8(buf) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return false;
  }
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) {
      return false;
    }
  }
  return true;
}

function unwrapToolResultField1(blob) {
  if (!blob || blob.length < 2 || blob[0] !== 0x0a || !consumesEntireProtobufMessage(blob)) {
    return '';
  }
  const lenRes = readVarint(blob, 1);
  if (!lenRes) return '';
  const firstFieldEnd = lenRes.end + lenRes.value;
  if (isPrintableUtf8(blob) && firstFieldEnd !== blob.length) {
    return '';
  }
  return decodeUtf8Text(blob.subarray(lenRes.end, firstFieldEnd));
}

/**
 * Extract the stored tool result text from a `step_type = 132` protobuf payload
 * (`field 140 -> field 2`, unwrapping `field 1` when protobuf-wrapped).
 * Mirrors `GeminiHistoryReader.toolResultBody`.
 *
 * @param {Uint8Array|Buffer} payload
 * @returns {string}
 */
export function extractStepToolResultText(payload) {
  if (!payload || !(payload instanceof Uint8Array || Buffer.isBuffer(payload))) {
    return '';
  }
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  if (buf.length === 0) return '';
  let direct = '';
  let unwrapped = '';
  try {
    walkLengthDelimited(buf, (field, renderBlob) => {
      if (field !== 140) return false;
      walkLengthDelimited(renderBlob, (innerField, valueBlob) => {
        if (innerField !== 2 || valueBlob.length === 0) return false;
        const nested = unwrapToolResultField1(valueBlob);
        if (nested && nested.trim()) {
          unwrapped = nested;
          return true;
        }
        if (!direct) {
          const text = decodeUtf8Text(valueBlob);
          if (text && text.trim()) direct = text;
        }
        return false;
      });
      return Boolean(unwrapped);
    });
  } catch {
    // Keep whatever parsed cleanly
  }
  return unwrapped || direct;
}
