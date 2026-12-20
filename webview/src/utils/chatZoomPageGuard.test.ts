import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { sendBridgeEvent } from './bridge';
import { BRIDGE_READY_EVENT } from './bridgeStartup';
import { stepChatZoom } from './chatZoomPreference';

vi.mock('./bridge', () => ({ sendBridgeEvent: vi.fn() }));
vi.mock('./chatZoomPreference', () => ({ stepChatZoom: vi.fn(), resetChatZoom: vi.fn() }));

type ChangeHandler = () => void;

const setDpr = (value: number) => {
  Object.defineProperty(window, 'devicePixelRatio', { value, configurable: true });
};

const sentIds = () => vi.mocked(sendBridgeEvent).mock.calls
  .filter(([event]) => event === 'reset_page_zoom')
  .map(([, content]) => content);

/** jsdom has no matchMedia; keep the handler of the most recently created query. */
const stubMatchMedia = () => {
  const queries: string[] = [];
  let latest: ChangeHandler | null = null;
  const matchMedia = vi.fn((query: string) => {
    queries.push(query);
    return {
      addEventListener: (_type: 'change', handler: ChangeHandler) => {
        latest = handler;
      },
      removeEventListener: () => {
        latest = null;
      },
    };
  });
  Object.defineProperty(window, 'matchMedia', { value: matchMedia, configurable: true });
  return { queries, fire: () => latest?.() };
};

describe('chatZoomPageGuard', () => {
  let guard: typeof import('./chatZoomPageGuard');
  let uninstall: () => void;
  let leaveChat: () => void;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.mocked(sendBridgeEvent).mockReturnValue(true);
    setDpr(1);
    guard = await import('./chatZoomPageGuard');
    leaveChat = (await import('./chatZoomGesture')).installChatZoomGestures();
    uninstall = guard.installChatZoomPageGuard();
  });

  afterEach(() => {
    uninstall();
    leaveChat();
    vi.useRealTimers();
  });

  /** Re-installs under a matchMedia stub; installing twice would reuse the first instance. */
  const reinstallWithMedia = () => {
    uninstall();
    const media = stubMatchMedia();
    uninstall = guard.installChatZoomPageGuard();
    return media;
  };

  it('stays silent while the device pixel ratio is unchanged', () => {
    window.dispatchEvent(new Event('resize'));

    expect(sendBridgeEvent).not.toHaveBeenCalled();
  });

  it('resets native pinch scale independently of DPR while chat is active', () => {
    const viewport = Object.assign(new EventTarget(), { scale: 1 });
    vi.stubGlobal('visualViewport', viewport);
    try {
      uninstall();
      uninstall = guard.installChatZoomPageGuard();
      viewport.dispatchEvent(new Event('resize'));
      expect(sendBridgeEvent).not.toHaveBeenCalled();
      viewport.scale = 1.2;
      viewport.dispatchEvent(new Event('resize'));
      expect(sendBridgeEvent).toHaveBeenCalledExactlyOnceWith('reset_pinch_zoom');
      leaveChat();
      viewport.dispatchEvent(new Event('resize'));
      expect(sendBridgeEvent).toHaveBeenCalledTimes(1);
      expect(stepChatZoom).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('resets native page zoom without replaying an already handled implicit Ctrl+wheel', () => {
    const wheel = new WheelEvent('wheel', { deltaY: -100 });
    Object.defineProperty(wheel, 'ctrlKey', { value: true });
    window.dispatchEvent(wheel);
    setDpr(1.1);
    window.dispatchEvent(new Event('resize'));
    expect(sentIds()).toHaveLength(1);
    guard.handlePageZoomReset({ requestId: sentIds()[0], previousZoomLevel: 0.5 });
    expect(stepChatZoom).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('asks Java to put the page zoom back when the ratio changes', () => {
    setDpr(1.1);
    window.dispatchEvent(new Event('resize'));

    expect(sentIds()).toHaveLength(1);
  });

  it('replays the reset zoom level as one conversation zoom step', () => {
    setDpr(1.1);
    window.dispatchEvent(new Event('resize'));

    guard.handlePageZoomReset(JSON.stringify({ previousZoomLevel: 0.5227, requestId: sentIds()[0] }));

    expect(stepChatZoom).toHaveBeenCalledWith(1);
  });

  it('steps out when the gesture had zoomed the page out', () => {
    setDpr(0.9);
    window.dispatchEvent(new Event('resize'));

    guard.handlePageZoomReset({ previousZoomLevel: -0.3, requestId: sentIds()[0] });

    expect(stepChatZoom).toHaveBeenCalledWith(-1);
  });

  it('ignores resets of an already neutral page zoom', () => {
    setDpr(1.1);
    window.dispatchEvent(new Event('resize'));

    guard.handlePageZoomReset({ previousZoomLevel: 0, requestId: sentIds()[0] });

    expect(stepChatZoom).not.toHaveBeenCalled();
  });

  it('ignores malformed replies', () => {
    setDpr(1.1);
    window.dispatchEvent(new Event('resize'));
    guard.handlePageZoomReset('not json');
    guard.handlePageZoomReset('{}');
    guard.handlePageZoomReset({ previousZoomLevel: '1', requestId: sentIds()[0] });

    expect(stepChatZoom).not.toHaveBeenCalled();
  });

  it('retries a gesture made before bridge readiness and replays it once', () => {
    vi.mocked(sendBridgeEvent).mockReturnValueOnce(false);
    setDpr(1.1);
    window.dispatchEvent(new Event('resize'));
    window.dispatchEvent(new Event(BRIDGE_READY_EVENT));
    expect(sentIds()).toHaveLength(2);
    const reply = { requestId: sentIds()[1], previousZoomLevel: 0.5 };
    guard.handlePageZoomReset(reply);
    guard.handlePageZoomReset(reply);
    expect(stepChatZoom).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('leaves chat zoom alone when a settings gesture is acknowledged back in chat', async () => {
    leaveChat();
    setDpr(1.1);
    window.dispatchEvent(new Event('resize'));
    leaveChat = (await import('./chatZoomGesture')).installChatZoomGestures();
    guard.handlePageZoomReset({ requestId: sentIds()[0], previousZoomLevel: 0.5 });
    expect(stepChatZoom).not.toHaveBeenCalled();
  });

  it('collapses changes that arrive while a request is in flight', () => {
    setDpr(1.1);
    window.dispatchEvent(new Event('resize'));
    setDpr(1.2);
    window.dispatchEvent(new Event('resize'));
    expect(sentIds()).toHaveLength(1);

    guard.handlePageZoomReset({ requestId: sentIds()[0], previousZoomLevel: 0.4 });
    expect(sentIds()).toHaveLength(2);

    setDpr(1.3);
    window.dispatchEvent(new Event('resize'));
    expect(sentIds()).toHaveLength(2);
  });

  it('recovers when Java never replies', () => {
    vi.useFakeTimers();
    setDpr(1.1);
    window.dispatchEvent(new Event('resize'));

    vi.advanceTimersByTime(2000);

    setDpr(1.2);
    window.dispatchEvent(new Event('resize'));
    expect(sentIds()).toHaveLength(2);
    guard.handlePageZoomReset({ requestId: sentIds()[0], previousZoomLevel: -0.4 });
    guard.handlePageZoomReset({ requestId: sentIds()[1], previousZoomLevel: 0.4 });
    expect(stepChatZoom).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('ignores an unsolicited reply', () => {
    guard.handlePageZoomReset('{"previousZoomLevel":1}');

    expect(stepChatZoom).not.toHaveBeenCalled();
  });

  it('follows the ratio through the resolution media query', () => {
    const media = reinstallWithMedia();
    expect(media.queries).toEqual(['(resolution: 1dppx)']);

    setDpr(1.25);
    media.fire();

    expect(media.queries).toContain('(resolution: 1.25dppx)');
    expect(sentIds()).toHaveLength(1);
  });

  it('does not report a media query change that leaves the ratio alone', () => {
    const media = reinstallWithMedia();

    media.fire();

    expect(sendBridgeEvent).not.toHaveBeenCalled();
  });

  it('stops watching once uninstalled', () => {
    const media = reinstallWithMedia();
    uninstall();

    setDpr(1.5);
    media.fire();
    window.dispatchEvent(new Event('resize'));

    expect(sendBridgeEvent).not.toHaveBeenCalled();
  });
});
