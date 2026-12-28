/** Input history operations shared by the chat input box and Settings. */
import { sendToJava } from '../../../utils/bridge.js';
import {
  canUseLocalStorage,
  cleanupCounts,
  loadCounts,
  loadHistory,
  loadTimestamps,
  removeHistoryRecords,
  saveTimestamps,
  writeCounts,
  writeHistoryItems,
  writeTimestamps,
} from './inputHistoryPersistence.js';

export {
  HISTORY_STORAGE_KEY,
  HISTORY_COUNTS_KEY,
  HISTORY_TIMESTAMPS_KEY,
  HISTORY_ENABLED_KEY,
  canUseLocalStorage,
  cleanupCounts,
  isHistoryCompletionEnabled,
  loadCounts,
  loadHistory,
  loadTimestamps,
  saveHistory,
  saveTimestamps,
} from './inputHistoryPersistence.js';

/**
 * History item with importance (usage count) and timestamp
 */
export interface HistoryItem {
  /** Content text */
  text: string;
  /** Importance level (usage count, higher = more important) */
  importance: number;
  /** Timestamp when the item was last used (ISO string) */
  timestamp?: string;
}

/**
 * Keep the stored history bounded to avoid unbounded localStorage growth.
 * Note: The actual limit is 200 in the backend (.codemoss)
 */
export const MAX_HISTORY_ITEMS = 200;
export const INVISIBLE_CHARS_RE = /[\u200B-\u200D\uFEFF]/g;

/**
 * Separator regex for splitting text into fragments
 * Includes: comma, period, semicolon, Chinese punctuation, whitespace, newlines
 */
const SEPARATORS_RE = /[,，.。;；、\s\n\r]+/;

/**
 * Maximum text length to perform fragment splitting
 * Longer texts are stored as-is without splitting
 */
const MAX_SPLIT_LENGTH = 300;

/**
 * Minimum fragment length to be recorded
 * Fragments shorter than this are ignored
 */
const MIN_FRAGMENT_LENGTH = 3;

/**
 * Split text into fragments by separators for fine-grained history matching
 *
 * Rules:
 * - If text length > MAX_SPLIT_LENGTH, return empty array (skip recording entirely)
 * - Split by separators (comma, period, semicolon, whitespace, etc.)
 * - Filter out fragments shorter than MIN_FRAGMENT_LENGTH
 * - Include the original text as well (if >= MIN_FRAGMENT_LENGTH)
 * - Deduplicate fragments
 */
export function splitTextToFragments(text: string): string[] {
  const trimmed = text.trim();

  // Skip recording for long texts (e.g., code snippets)
  if (trimmed.length > MAX_SPLIT_LENGTH) {
    return [];
  }

  // Split by separators
  const rawFragments = trimmed.split(SEPARATORS_RE);

  // Filter and deduplicate
  const result = new Set<string>();

  for (const fragment of rawFragments) {
    const cleaned = fragment.trim();
    if (cleaned.length >= MIN_FRAGMENT_LENGTH) {
      result.add(cleaned);
    }
  }

  // Also include the original text if it's long enough
  if (trimmed.length >= MIN_FRAGMENT_LENGTH) {
    result.add(trimmed);
  }

  return Array.from(result);
}

// ============================================================================
// History Management APIs (for Settings page)
// ============================================================================

/**
 * Delete a specific history item
 * Dual-write: localStorage + .codemoss
 */
export function deleteHistoryItem(item: string): void {
  // Write to localStorage (sync)
  if (canUseLocalStorage()) {
    try {
      const items = loadHistory();
      const filtered = items.filter((i) => i !== item);
      writeHistoryItems(filtered);

      // Also remove from counts
      const counts = loadCounts();
      delete counts[item];
      writeCounts(counts);

      // Also remove from timestamps
      const timestamps = loadTimestamps();
      delete timestamps[item];
      writeTimestamps(timestamps);
    } catch {
      // Ignore errors
    }
  }

  // Also sync to .codemoss (async)
  sendToJava('delete_input_history_item', item);
}

/**
 * Clear all history items
 * Dual-write: localStorage + .codemoss
 */
export function clearAllHistory(): void {
  // Write to localStorage (sync)
  if (canUseLocalStorage()) {
    try {
      removeHistoryRecords();
    } catch {
      // Ignore errors
    }
  }

  // Also sync to .codemoss (async)
  sendToJava('clear_input_history', {});
}

/**
 * Load history items with their importance (usage count) and timestamp
 * Returns items sorted by importance (descending)
 */
export function loadHistoryWithImportance(): HistoryItem[] {
  const items = loadHistory();
  const counts = loadCounts();
  const timestamps = loadTimestamps();

  // Merge items with their counts and timestamps, default importance is 1
  const result: HistoryItem[] = items.map((text) => ({
    text,
    importance: counts[text] || 1,
    timestamp: timestamps[text],
  }));

  // Sort by importance descending
  result.sort((a, b) => b.importance - a.importance);

  return result;
}

/**
 * Add a new history item manually
 * @param text Content text
 * @param importance Initial importance (default: 1)
 */
export function addHistoryItem(text: string, importance: number = 1): void {
  const sanitized = text.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  if (!sanitized) return;

  if (!canUseLocalStorage()) return;

  try {
    // Add to history list
    const items = loadHistory();
    // Remove if already exists (to avoid duplicates)
    const filtered = items.filter((i) => i !== sanitized);
    const newItems = [...filtered, sanitized].slice(-MAX_HISTORY_ITEMS);
    writeHistoryItems(newItems);

    // Set importance
    const counts = loadCounts();
    const timestamps = loadTimestamps();
    counts[sanitized] = Math.max(1, Math.floor(importance));
    const cleaned = cleanupCounts(counts, timestamps);
    writeCounts(cleaned);
    writeTimestamps(timestamps);

    // Save timestamp
    saveTimestamps([sanitized]);
  } catch {
    // Ignore errors
  }

  // Sync to backend
  sendToJava('record_input_history', JSON.stringify([sanitized]));
}

/**
 * Update an existing history item's content and/or importance
 * @param oldText Original content
 * @param newText New content (if different from oldText)
 * @param importance New importance value
 */
export function updateHistoryItem(
  oldText: string,
  newText: string,
  importance: number
): void {
  if (!canUseLocalStorage()) return;

  const sanitizedNew = newText.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  if (!sanitizedNew) return;

  try {
    const items = loadHistory();
    const counts = loadCounts();
    const timestamps = loadTimestamps();

    // Find and update the item
    const index = items.indexOf(oldText);
    if (index === -1) {
      // Item not found, add as new
      addHistoryItem(sanitizedNew, importance);
      return;
    }

    // Update content if changed
    if (oldText !== sanitizedNew) {
      // Check if new text already exists
      const existingIndex = items.indexOf(sanitizedNew);
      if (existingIndex !== -1 && existingIndex !== index) {
        // Merge: remove old, update existing with higher importance
        items.splice(index, 1);
        delete counts[oldText];
        delete timestamps[oldText];
        counts[sanitizedNew] = Math.max(
          counts[sanitizedNew] || 1,
          Math.max(1, Math.floor(importance))
        );
      } else {
        // Update in place
        items[index] = sanitizedNew;
        delete counts[oldText];
        // Transfer timestamp from old to new
        if (timestamps[oldText]) {
          timestamps[sanitizedNew] = timestamps[oldText];
          delete timestamps[oldText];
        }
        counts[sanitizedNew] = Math.max(1, Math.floor(importance));
      }
    } else {
      // Only update importance
      counts[oldText] = Math.max(1, Math.floor(importance));
    }

    writeHistoryItems(items);
    const cleaned = cleanupCounts(counts, timestamps);
    writeCounts(cleaned);
    writeTimestamps(timestamps);
  } catch {
    // Ignore errors
  }

  // Sync deletion of old item and addition of new
  if (oldText !== sanitizedNew) {
    sendToJava('delete_input_history_item', oldText);
    sendToJava('record_input_history', JSON.stringify([sanitizedNew]));
  }
}

/**
 * Clear history items with low importance (importance <= threshold)
 * @param threshold Items with importance <= this value will be deleted (default: 1)
 * @returns Number of items deleted
 */
export function clearLowImportanceHistory(threshold: number = 1): number {
  if (!canUseLocalStorage()) return 0;

  try {
    const items = loadHistory();
    const counts = loadCounts();
    const timestamps = loadTimestamps();

    let deletedCount = 0;
    const itemsToKeep: string[] = [];
    const itemsToDelete: string[] = [];

    for (const item of items) {
      const importance = counts[item] || 1;
      if (importance <= threshold) {
        itemsToDelete.push(item);
        delete counts[item];
        delete timestamps[item];
        deletedCount++;
      } else {
        itemsToKeep.push(item);
      }
    }

    writeHistoryItems(itemsToKeep);
    writeCounts(counts);
    writeTimestamps(timestamps);

    // Sync deletions to backend
    for (const item of itemsToDelete) {
      sendToJava('delete_input_history_item', item);
    }

    return deletedCount;
  } catch {
    return 0;
  }
}
