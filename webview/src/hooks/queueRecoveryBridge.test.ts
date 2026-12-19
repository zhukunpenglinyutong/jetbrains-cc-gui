import { queueRecoveryRequest } from './queueRecoveryBridge';

it.each([
  ['restore', 'QUEUE_RESTORE_UNCONFIRMED'],
  ['retryItem', 'QUEUE_RESTORE_UNCONFIRMED'],
  ['putAttachment', 'QUEUE_BACKUP_TIMEOUT'],
  ['discard', 'QUEUE_BACKUP_TIMEOUT'],
])('distinguishes a missing %s reply from a definite rejection', async (action, expected) => {
  vi.useFakeTimers();
  const send = vi.fn();
  vi.stubGlobal('sendToJava', send);
  try {
    const request = { action, provider: 'claude', sessionId: 'test' };
    const timeout = expect(queueRecoveryRequest(request)).rejects.toThrow(expected);
    await vi.runAllTimersAsync();
    await timeout;

    const rejected = queueRecoveryRequest(request);
    const { requestId } = JSON.parse(send.mock.calls[1][0].slice('queue_recovery:'.length));
    window.dispatchEvent(new CustomEvent('queue-recovery-response', {
      detail: { requestId, ok: false, error: 'QUEUE_QUOTA_EXCEEDED' },
    }));
    await expect(rejected).rejects.toThrow('QUEUE_QUOTA_EXCEEDED');
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
