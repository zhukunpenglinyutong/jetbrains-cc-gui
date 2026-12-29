/**
 * End-to-end coverage for editing queued messages.
 *
 * A submission made while a turn is running is queued instead of sent. Each
 * queued row offers an edit action that takes the message back out of the queue
 * and restores it into the input draft, as if it had never been submitted.
 *
 * These tests drive that flow in a real Chromium page: queue a message while
 * the chat is busy, edit it, and assert what ends up in the draft. The four
 * paths covered are the ones a user can actually reach here - restore into an
 * empty draft, merge into an unsent draft, restore with attachments, and remove
 * a queued row instead of editing it.
 *
 * The "attachments cannot be restored" branch is deliberately absent: the input
 * owns its attachments in this app, so it always accepts them. That branch is
 * unit tested through a stubbed target instead.
 */

import { expect, test, type Page } from '@playwright/test';
import { APP_VERSION } from '../src/version/version';

type QueueTestWindow = Window & typeof globalThis & {
  __sentMessages: string[];
  __steer?: { steerId: string; sessionId: string };
  __interrupts: number;
  __sentAttachments: Array<Array<{ data: string }>>;
  __attachmentSubmissionId?: string;
  sendToJava?: (message: string) => void;
};

/** Text currently held by the contenteditable input, trailing newlines trimmed. */
function draftText(page: Page) {
  return page.locator('.input-editable')
    .evaluate((input) => (input as HTMLElement).innerText.replace(/[\r\n]+$/, ''));
}

function sentMessages(page: Page) {
  return page.evaluate(() => (window as QueueTestWindow).__sentMessages);
}

/** Puts the chat into the busy state that makes submissions queue instead of send. */
function startTurn(page: Page) {
  return page.evaluate(() => window.showLoading?.('true'));
}

function endTurn(page: Page) {
  return page.evaluate(() => window.showLoading?.('false'));
}

const editable = (page: Page) => page.locator('.input-editable');

/** Submits while the chat is busy and waits for the row to land in the queue. */
async function queueMessage(page: Page, text: string) {
  await editable(page).fill(text);
  await editable(page).press('Enter');
  // Match on the container: a row locator would match several rows once the
  // queue holds more than one message.
  await expect(page.locator('.message-queue')).toContainText(text);
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript((appVersion) => {
    localStorage.setItem('lastSeenChangelogVersion', appVersion);
    localStorage.setItem('model-selection-state', JSON.stringify({
      provider: 'claude',
      claudeModel: 'claude-sonnet-4-6',
      claudePermissionMode: 'bypassPermissions',
    }));

    const bridge = window as QueueTestWindow;
    bridge.__sentMessages = [];
    bridge.__interrupts = 0;
    bridge.__sentAttachments = [];
    bridge.sendToJava = (message) => {
      if (message.startsWith('queue_recovery:')) {
        const request = JSON.parse(message.slice('queue_recovery:'.length));
        const silent = new URLSearchParams(location.search).get('silent');
        if (silent === 'bind' || (silent === 'writes' && request.action !== 'bind')) return;
        const detail = {
          requestId: request.requestId, ok: true, owner: 'edit-test', candidates: [],
          revision: request.revision ?? 0, blobHash: 'test-attachment',
        };
        queueMicrotask(() => window.dispatchEvent(new CustomEvent('queue-recovery-response', { detail })));
      }
      if (message.startsWith('steer_message:')) {
        bridge.__steer = JSON.parse(message.slice('steer_message:'.length));
      }
      if (message === 'interrupt_session:') bridge.__interrupts++;
      if (message.startsWith('create_new_session:')) {
        const { transitionToken } = JSON.parse(message.slice('create_new_session:'.length)) as {
          transitionToken: string;
        };
        // Provider selection replaces the session. Model the backend's accepted
        // transition before these tests start a turn in the selected provider.
        setTimeout(() => {
          window.sessionTransitionStarted?.('', '', transitionToken);
          window.clearMessages?.(undefined, transitionToken);
          window.historyLoadComplete?.(0, transitionToken);
        }, 0);
      }
      if (message.startsWith('send_message:')) {
        const payload = JSON.parse(message.slice('send_message:'.length)) as { text: string };
        bridge.__sentMessages.push(payload.text);
      }
      if (message.startsWith('send_message_with_attachments:')) {
        const payload = JSON.parse(message.slice('send_message_with_attachments:'.length)) as {
          text: string; clientMessageId: string; attachments: Array<{ data: string }>;
        };
        bridge.__sentMessages.push(payload.text);
        bridge.__sentAttachments.push(payload.attachments);
        bridge.__attachmentSubmissionId = payload.clientMessageId;
      }
      if (message.startsWith('get_session_suppliers:')) {
        const request = JSON.parse(message.slice('get_session_suppliers:'.length));
        window.onSessionSuppliers?.(JSON.stringify({ ...request, bindingToken: 'test-chat', modelMappingEnv: {} }));
      }
      if (message.startsWith('get_dependency_status:')) {
        setTimeout(() => {
          window.updateDependencyStatus?.(JSON.stringify({
            'claude-sdk': { status: 'installed', meetsMinimumVersion: true },
            'codex-sdk': { status: 'installed', meetsMinimumVersion: true },
          }));
        }, 0);
      }
    };
  }, APP_VERSION);

  await page.goto('/');
  await expect(page.locator('.input-editable')).toBeVisible();
  await expect(page.locator('.sdk-warning-bar')).toHaveCount(0);
  await page.addStyleTag({ content: '#__vconsole { display: none !important; }' });
});

for (const silent of ['bind', 'writes']) {
  test(`an unresponsive recovery host does not stall ordinary sends during ${silent}`, async ({ page }) => {
    await page.goto('/?silent=' + silent);
    await expect(editable(page)).toBeVisible();
    await expect(page.locator('.sdk-warning-bar')).toHaveCount(0);
    await startTurn(page);
    await queueMessage(page, 'first');
    await queueMessage(page, 'second');
    await endTurn(page);
    await expect.poll(() => sentMessages(page)).toEqual(['first']);
    await page.evaluate(() => window.onStreamStart!());
    await page.evaluate(() => window.onStreamEnd!());
    await endTurn(page);
    await expect.poll(() => sentMessages(page)).toEqual(['first', 'second']);
  });
}

test('a submission made while the chat is busy is queued instead of sent', async ({ page }) => {
  await startTurn(page);
  await queueMessage(page, 'first queued message');

  expect(await sentMessages(page)).toEqual([]);
  await expect(page.locator('.message-queue')).toBeVisible();
  await expect(page.locator('.input-editable')).toHaveText('');
});

async function foldSteerIntoReply(page: Page) {
  const timestamp = await page.evaluate(() => {
    const sessionId = 'steer-session';
    window.setSessionId!(sessionId);
    window.updateMessages!(JSON.stringify([{ type: 'user', content: 'Question' }]));
    window.showLoading!('true');
    window.onStreamStart!();
    window.onSteerCapabilities!(JSON.stringify({ sessionId, steer: true }));
    window.onContentDelta!('Preparing.');
    return Date.now();
  });
  const rows = page.locator('.message .message-content');
  await expect(rows).toHaveText(['Question', 'Preparing.']);
  await queueMessage(page, 'Use B');
  await page.locator('.message-queue-steer').click();
  await expect(page.locator('.message-steer-badge-pending')).toHaveCount(1);
  await page.evaluate(timestamp => {
    const request = (window as QueueTestWindow).__steer;
    window.onSteerReceipt!(JSON.stringify({ ...request, status: 'folded', atResult: false }));
    // The SDK timestamps the newest block while Java keeps the row creation time.
    const text = 'Preparing. Answer to B.';
    window.updateMessageTail!(JSON.stringify([{
      type: 'assistant', content: text, timestamp,
      raw: { timestamp: new Date(Date.now() + 1000).toISOString(), message: { content: [{ type: 'text', text }] } },
    }]), 1);
  }, timestamp);
  await expect(page.locator('.message-queue-item')).toHaveCount(0);
  await expect(page.locator('.message-steer-badge-delivered')).toHaveCount(1);
  const expected = ['Question', 'Preparing.', 'Use B', 'Answer to B.'];
  await expect(rows).toHaveText(expected);
  return { rows, expected, timestamp };
}

test('a mid-turn steer stays before its answer across Claude compaction', async ({ page }) => {
  const { rows, expected, timestamp } = await foldSteerIntoReply(page);
  await page.evaluate(timestamp => {
    window.onCompactionBoundary!();
    window.updateMessages!(JSON.stringify([
      { type: 'user', content: 'Question' },
      { type: 'assistant', content: 'Preparing. Answer to B.', timestamp },
      { type: 'system', timestamp: Date.now(), raw: { subtype: 'compact_boundary' } },
      { type: 'user', content: 'Summary', timestamp: Date.now(), raw: { isCompactSummary: true } },
    ]));
  }, timestamp);
  await expect(rows.last()).toContainText('Compact summary');
  await expect(rows).toHaveText([...expected, /Compact summary/]);
});

test('a mid-turn steer leaves the queue and splits the live assistant before stream end', async ({ page }) => {
  const { rows, expected } = await foldSteerIntoReply(page);
  await page.evaluate(() => window.onStreamEnd!());
  await endTurn(page);
  await expect(rows).toHaveText(expected);
  // The CLI consumed the instruction later than the click. The saved
  // prefix already includes part of the projected continuation.
  await page.evaluate(() => {
    const { steerId } = (window as QueueTestWindow).__steer!;
    window.updateMessages!(JSON.stringify([
      { type: 'user', content: 'Question' },
      { type: 'assistant', content: 'Preparing. Answer', raw: { uuid: 'before' } },
      { type: 'user', content: 'Use B', raw: { uuid: 'steer', steered: true, steerId } },
    ]));
  });
  await expect(rows).toHaveText(['Question', 'Preparing. Answer', 'Use B', 'to B.']);
  expect(await sentMessages(page)).toEqual([]);
});

test('serialized assistant snapshots render the reply instead of the JSON envelope', async ({ page }) => {
  const rows = page.locator('.message .message-content');
  await page.evaluate(() => {
    window.setSessionId!('serialized');
    window.updateMessages!(JSON.stringify([
      { type: 'user', content: 'Question' },
      { type: 'assistant', content: '', raw: JSON.stringify({ message: { content: [{ type: 'text', text: 'First' }] } }) },
    ]));
  });
  await expect(rows).toHaveText(['Question', 'First']);
  await page.evaluate(() => window.updateMessageTail!(JSON.stringify([{
    type: 'assistant', content: '', raw: JSON.stringify({ content: [{ type: 'text', text: 'Updated' }] }),
  }]), 1));
  await expect(rows).toHaveText(['Question', 'Updated']);
});

test('repeated prompts retain their own attachment labels after a full refresh', async ({ page }) => {
  await page.evaluate(() => window.setSessionId!('files'));
  const send = async (name: string, count: number) => {
    await page.locator('input.hidden-file-input').setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(name) });
    await expect(page.locator('.attachment-item')).toHaveCount(1);
    await editable(page).fill('read');
    await editable(page).press('Enter');
    await expect.poll(() => sentMessages(page)).toHaveLength(count);
    return { type: 'user', content: 'read', timestamp: Date.now(),
      raw: { message: { content: [{ type: 'text', text: 'read' }] } } };
  };
  const first = await send('A.txt', 1);
  await page.evaluate(first => window.updateMessages!(JSON.stringify([first])), first);
  const labels = page.locator('.message-attachment-chip-name');
  await expect(labels).toHaveText(['A.txt']);
  await page.evaluate(() => { window.onStreamStart!(); window.onContentDelta!('OK'); });
  await expect(page.locator('.message .message-content').last()).toHaveText('OK');
  await page.evaluate(() => { window.onStreamEnd!(); window.showLoading!('false'); });
  const second = await send('B.txt', 2);
  await page.evaluate(rows => window.updateMessages!(JSON.stringify(rows)),
    [first, { type: 'assistant', content: 'OK' }, second, { type: 'assistant', content: 'Done' }]);
  await expect(page.locator('.message .message-content').last()).toHaveText('Done');
  await expect(labels).toHaveText(['A.txt', 'B.txt']);
});

test('stopping during preflight restores the attachment and waits for explicit retry', async ({ page }) => {
  await page.evaluate(() => window.setSessionId!('files'));
  await page.locator('input.hidden-file-input').setInputFiles({
    name: 'first.txt', mimeType: 'text/plain', buffer: Buffer.from('original content'),
  });
  await expect(page.locator('.attachment-item')).toHaveCount(1);
  await editable(page).fill('first');
  await editable(page).press('Enter');
  await expect.poll(() => sentMessages(page)).toEqual(['first']);
  await queueMessage(page, 'second');
  await page.locator('.stop-button').click();
  await expect.poll(() => page.evaluate(() => (window as QueueTestWindow).__interrupts)).toBe(1);
  await page.evaluate(() => {
    const id = (window as QueueTestWindow).__attachmentSubmissionId!;
    window.showLoading!(false);
    window.onSendPreflightResult!(id, 'cancelled');
  });
  await expect(page.locator('.queue-recovery')).toContainText('Paused · 2 pending');
  expect(await sentMessages(page)).toEqual(['first']);
  await page.getByRole('button', { name: 'Continue sending', exact: true }).click();
  await expect.poll(() => sentMessages(page)).toEqual(['first', 'first']);
  const files = await page.evaluate(() => (window as QueueTestWindow).__sentAttachments);
  expect(files[1]).toEqual(files[0]);
  await page.evaluate(() => {
    window.onSendPreflightResult!((window as QueueTestWindow).__attachmentSubmissionId!, 'accepted');
    window.onStreamStart!();
    window.onStreamEnd!();
  });
  await expect.poll(() => sentMessages(page)).toEqual(['first', 'first', 'second']);
});

test('a session switch during deferred submit never sends the old draft into the new chat', async ({ page }) => {
  await editable(page).fill('for the outgoing chat');
  const token = 'backend:deferred-switch';
  await page.evaluate(token => {
    // One browser task puts the IDE action between the shortcut and its timer.
    document.dispatchEvent(new CustomEvent('ideaSend'));
    window.sessionTransitionStarted!('incoming', '', token);
  }, token);
  await expect(page.locator('.message-queue')).toContainText('for the outgoing chat');
  expect(await sentMessages(page)).toEqual([]);
  await page.evaluate(token => {
    window.clearMessages!(undefined, token);
    window.historyLoadComplete!(0, token);
  }, token);
  await expect(page.locator('.message-queue')).toHaveCount(0);
  await editable(page).fill('for the new chat');
  await editable(page).press('Enter');
  await expect.poll(() => sentMessages(page)).toEqual(['for the new chat']);
});

test('a turn starting during deferred submit holds the draft until it ends', async ({ page }) => {
  await editable(page).fill('after this turn');
  await page.evaluate(() => {
    document.dispatchEvent(new CustomEvent('ideaSend'));
    window.showLoading!('true');
    window.onStreamStart!();
  });
  await expect(page.locator('.message-queue')).toContainText('after this turn');
  expect(await sentMessages(page)).toEqual([]);
  await page.evaluate(() => { window.onStreamEnd!(); window.showLoading!('false'); });
  await expect.poll(() => sentMessages(page)).toEqual(['after this turn']);
  await expect(page.locator('.message-queue')).toHaveCount(0);
});

test('Send now sends only the selected message and preserves the unsent draft', async ({ page }) => {
  await startTurn(page);
  await queueMessage(page, 'first queued');
  await queueMessage(page, 'send this now');
  await editable(page).fill('unsent draft');

  await page.locator('.message-queue-item').filter({ hasText: 'send this now' })
    .locator('.message-queue-send-now').click();

  expect(await page.evaluate(() => (window as QueueTestWindow).__interrupts)).toBe(1);
  expect(await sentMessages(page)).toEqual([]);
  await expect(page.locator('.message-queue-item')).toHaveCount(2);
  await endTurn(page);
  await expect.poll(() => sentMessages(page)).toEqual(['send this now']);
  await expect(page.locator('.message-queue-item')).toHaveText('1first queued');
  expect(await draftText(page)).toBe('unsent draft');
});

test('editing a queued message restores it into the draft and sends it again', async ({ page }) => {
  await startTurn(page);
  await queueMessage(page, 'restore me');

  await page.locator('.message-queue-edit').first().click();

  await expect(page.locator('.message-queue')).toHaveCount(0);
  expect(await draftText(page)).toBe('restore me');

  // The restored draft is an ordinary draft again: once the turn ends it is
  // sent like any other message, not re-queued.
  await endTurn(page);
  await editable(page).press('Enter');
  await expect.poll(() => sentMessages(page)).toEqual(['restore me']);
});

test('editing a queued message with an unsent draft appends instead of overwriting', async ({ page }) => {
  await startTurn(page);
  await queueMessage(page, 'from the queue');

  // A draft the user typed after queueing must survive the restore.
  await editable(page).fill('typed while waiting');
  await page.locator('.message-queue-edit').first().click();

  await expect(page.locator('.message-queue')).toHaveCount(0);
  expect(await draftText(page)).toBe('typed while waiting\n\nfrom the queue');
  await expect(page.locator('.toast-container')).toContainText('added to the current draft');
});

test('editing a queued message brings its attachments back', async ({ page }) => {
  const base64 = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    canvas.getContext('2d')!.fillStyle = '#ff0000';
    canvas.getContext('2d')!.fillRect(0, 0, 1, 1);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  await editable(page).evaluate((input, data) => {
    const clipboard = new DataTransfer();
    clipboard.items.add(new File([Uint8Array.from(atob(data), byte => byte.charCodeAt(0))],
      'queue-edit.png', { type: 'image/png' }));
    input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true, cancelable: true }));
  }, base64);
  await expect(page.locator('.attachment-item')).toHaveCount(1);

  await startTurn(page);
  await queueMessage(page, 'with an image');
  // Queueing hands the attachments over with the message.
  await expect(page.locator('.attachment-item')).toHaveCount(0);

  await page.locator('.message-queue-edit').first().click();

  await expect(page.locator('.attachment-item')).toHaveCount(1);
  expect(await draftText(page)).toBe('with an image');
});

/**
 * Switches the active provider through the toolbar selector.
 */
async function selectProvider(page: Page, providerId: string) {
  await page.locator('.button-area-left .selector-button').nth(1).click();
  await page.locator(`[data-provider-id="${providerId}"]`).click();

  await expect(page.locator('.button-area').first()).toHaveAttribute('data-provider', providerId);
  await expect.poll(() => page.evaluate(() => window.__sessionTransitioning === true)).toBe(false);
}

test('queueing and editing behave the same on a non-Claude provider', async ({ page }) => {
  // The queue is driven by the shared busy state, not by the active provider,
  // so a Codex turn has to behave exactly like a Claude one.
  await selectProvider(page, 'codex');

  await startTurn(page);
  await queueMessage(page, 'queued on codex');

  await page.locator('.message-queue-edit').first().click();

  await expect(page.locator('.message-queue')).toHaveCount(0);
  expect(await draftText(page)).toBe('queued on codex');
});

for (const providerId of ['pi', 'opencode'] as const) {
  test(`queueing and editing work on the ${providerId} provider`, async ({ page }) => {
    await selectProvider(page, providerId);

    await startTurn(page);
    await queueMessage(page, `queued on ${providerId}`);

    await page.locator('.message-queue-edit').first().click();

    await expect(page.locator('.message-queue')).toHaveCount(0);
    expect(await draftText(page)).toBe(`queued on ${providerId}`);

    // The restored draft is sent through the provider that is active now.
    await endTurn(page);
    await editable(page).press('Enter');
    await expect.poll(() => sentMessages(page)).toEqual([`queued on ${providerId}`]);
  });
}

/** Queues `text` followed by an inline quote chip holding `quote`. */
async function queueQuotedMessage(page: Page, text: string, quote: string) {
  await editable(page).click();
  await editable(page).pressSequentially(`${text} `);
  await page.evaluate((quoteText) => window.addQuotedSnippet?.(JSON.stringify({ text: quoteText })), quote);
  await expect(editable(page).locator('.quote-tag')).toHaveCount(1);
  await editable(page).press('Enter');
  await expect(page.locator('.message-queue')).toContainText(text);
}

/**
 * Typing renders the input's tags, and that pass forgets every quote the input
 * no longer shows. Waits past the tag-rendering debounce so it has run.
 */
async function typeNextMessage(page: Page, text: string) {
  await editable(page).pressSequentially(text);
  await page.waitForTimeout(600);
}

test('a queued message keeps its quote while the next message is typed', async ({ page }) => {
  await startTurn(page);
  await queueQuotedMessage(page, 'explain this', 'quoted line');
  await typeNextMessage(page, 'next message');

  await endTurn(page);

  await expect.poll(() => sentMessages(page)).toEqual([expect.stringContaining('> quoted line')]);
});

test('editing a queued message brings its quote chip back', async ({ page }) => {
  await startTurn(page);
  await queueQuotedMessage(page, 'explain this', 'quoted line');
  await typeNextMessage(page, 'next message');

  await page.locator('.message-queue-edit').first().click();

  await expect(editable(page).locator('.quote-tag')).toHaveCount(1);
  await endTurn(page);
  await editable(page).press('Enter');
  await expect.poll(() => sentMessages(page)).toEqual([expect.stringContaining('> quoted line')]);
});

test('removing a queued message leaves the rest of the queue alone', async ({ page }) => {
  await startTurn(page);
  await queueMessage(page, 'first queued');
  await queueMessage(page, 'second queued');
  await expect(page.locator('.message-queue-item')).toHaveCount(2);

  // Rows render reversed: the top row is the message queued last, so the first
  // remove button drops 'second queued' and leaves the one queued before it.
  await page.locator('.message-queue-remove').first().click();

  await expect(page.locator('.message-queue-item')).toHaveCount(1);
  await expect(page.locator('.message-queue')).toContainText('first queued');
  await expect(page.locator('.message-queue')).not.toContainText('second queued');
  // Removing is not editing: nothing is written back into the draft.
  expect(await draftText(page)).toBe('');
});

async function insertFiles(page: Page, paths: string[]) {
  await editable(page).press('End');
  await page.evaluate(files => window.insertFileReferencesAtCursor!(files), paths);
  await expect(editable(page).locator('.file-tag').last()).toHaveAttribute('data-file-path', paths[paths.length - 1]);
}

async function addReviewAndQuote(page: Page) {
  await editable(page).press('End');
  await page.evaluate(() => {
    const target = { targetId: 'chat', targetEpoch: '1' };
    window.setArtifactReviewTarget!(JSON.stringify(target));
    window.addArtifactReview!(JSON.stringify({ ...target, id: 'batch', path: 'notes.md', documentHash: 'v1',
      annotations: [{ id: 'a', revision: 1, selectedText: 'line', comment: 'review', startLine: 1, endLine: 1 }] }));
    window.addQuotedSnippet!(JSON.stringify({ text: 'keep @app.ts unchanged' }));
  });
  await expect(editable(page).locator('.quote-tag')).toHaveCount(1);
}

test('file insertion preserves embedded at signs, explicit paths and literal hashes', async ({ page }) => {
  const literal = 'ask dev@app.ts @@app.ts 用户@app.ts ops!@app.ts @other/app.ts @terminal://app.ts @app.ts#draft';
  await editable(page).fill(literal + ' ');
  await insertFiles(page, ['/one/app.ts']);
  await editable(page).press('Enter');
  await expect.poll(() => sentMessages(page)).toEqual([literal + ' @/one/app.ts']);
});

test('a second same-name selection keeps the first chip through queue editing and steering', async ({ page }) => {
  await page.evaluate(() => {
    const sessionId = 'files';
    window.setSessionId!(sessionId);
    window.showLoading!('true');
    window.onStreamStart!();
    window.onSteerCapabilities!(JSON.stringify({ sessionId, steer: true }));
  });
  const input = editable(page);
  await insertFiles(page, ['/one/app.ts']);
  await input.fill('compare @app.ts#L3-5 against ');
  const first = input.locator('.file-tag').first();
  await expect(first).toHaveAttribute('data-absolute-path', '/one/app.ts');
  await insertFiles(page, ['/two/app.ts']);
  await expect(first).toHaveAttribute('data-absolute-path', '/one/app.ts');
  await input.press('Enter');
  await page.locator('.message-queue-edit').click();
  await expect(first).toHaveAttribute('data-file-path', 'app.ts#L3-5');
  await input.press('Enter');
  await page.locator('.message-queue-steer').click();
  await expect.poll(() => page.evaluate(() => (window as QueueTestWindow).__steer)).toMatchObject({
    text: 'compare @/one/app.ts#L3-5 against @/two/app.ts',
  });
});

test('an accepted switch from an unassigned chat drops its file aliases', async ({ page }) => {
  await insertFiles(page, ['/private/old/app.ts']);
  await editable(page).locator('.file-tag-close').click();
  await page.evaluate(() => {
    const token = 'backend:open-history';
    window.sessionTransitionStarted!('other-chat', '', token);
    window.clearMessages!(undefined, token);
    window.historyLoadComplete!(0, token);
  });
  await editable(page).fill('inspect @app.ts with ');
  await insertFiles(page, ['/two/other.ts']);
  await editable(page).press('Enter');
  await expect.poll(() => sentMessages(page)).toEqual(['inspect @app.ts with @/two/other.ts']);
});

test('queue editing does not apply a later file choice to plain text in the saved draft', async ({ page }) => {
  await startTurn(page);
  const input = editable(page);
  await input.fill('leave @app.ts alone and inspect ');
  await insertFiles(page, ['/one/other.ts']);
  await input.press('Enter');
  await expect(page.locator('.message-queue-item')).toHaveCount(1);
  await insertFiles(page, ['/two/app.ts']);
  await input.locator('.file-tag-close').click();
  await page.locator('.message-queue-edit').click();
  await expect(input.locator('.file-tag')).toHaveCount(1);
  await input.press('End');
  await input.pressSequentially('now');
  await input.press('Enter');
  await expect(page.locator('.message-queue-item')).toHaveCount(1);
  await endTurn(page);
  await expect.poll(() => sentMessages(page)).toEqual(['leave @app.ts alone and inspect @/one/other.ts now']);
});

test('queue editing preserves overlapping names, punctuation and quoted review text', async ({ page }) => {
  await startTurn(page);
  const input = editable(page);
  await insertFiles(page, ['/one/app.ts', '/two/app.ts backup']);
  await input.fill('inspect @app.ts and @app.ts backup then @app.ts now ');
  const tags = input.locator('.file-tag');
  await expect(tags).toHaveCount(3);
  for (const [index, offset, text] of [[0, 1, 'backup '], [2, 0, '，']] as const) {
    await tags.nth(index).evaluate((tag, start) => {
      const node = tag.nextSibling!;
      window.getSelection()!.setBaseAndExtent(node, start, node, 1);
    }, offset);
    await page.keyboard.insertText(text);
  }
  await addReviewAndQuote(page);
  await input.press('Enter');
  await page.locator('.message-queue-edit').click();
  await expect(tags).toHaveCount(3);
  await expect(input.locator('.quote-tag')).toHaveCount(1);
  await input.press('Enter');
  await expect(page.locator('.message-queue-item')).toHaveCount(1);
  await endTurn(page);
  await expect.poll(() => sentMessages(page)).toEqual([expect.stringContaining(
    'inspect @/one/app.ts backup and @/two/app.ts backup then @/one/app.ts，now > keep @app.ts unchanged',
  )]);
});

test('review history retains quoted text after a page reload', async ({ page }) => {
  await editable(page).fill('inspect ');
  await addReviewAndQuote(page);
  await editable(page).press('Enter');
  await expect.poll(() => sentMessages(page)).toHaveLength(1);
  await page.reload();
  await editable(page).press('ArrowUp');
  await expect(editable(page)).toContainText('keep @app.ts unchanged');
  await editable(page).press('Enter');
  await expect.poll(() => sentMessages(page)).toEqual(['inspect > keep @app.ts unchanged']);
});
