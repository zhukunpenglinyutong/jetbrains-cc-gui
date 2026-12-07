import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { sendBridgeEvent } from './bridge';
import { BRIDGE_READY_EVENT } from './bridgeStartup';
import { stepChatZoom } from './chatZoomPreference';

vi.mock('./bridge', () => ({ sendBridgeEvent: vi.fn() }));
vi.mock('./chatZoomPreference', () => ({ stepChatZoom: vi.fn() }));

type ChangeHandler = () => void;

const setDpr = (value: number) => {
  Object.defineProperty(window, 'devicePixelRatio', { value, configurable: true });
};

const sentReasons = () => vi.mocked(sendBridgeEvent).mock.calls
  .filter(([event]) => event === 'reset_page_zoom')
  .map(([, content]) => (JSON.parse(content as string) as { reason: string }).reason);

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

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    setDpr(1);
    guard = await import('./chatZoomPageGuard');
    uninstall = guard.installChatZoomPageGuard();
  });

  afterEach(() => {
    uninstall();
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

  it('asks Java to put the page zoom back when the ratio changes', () => {
    setDpr(1.1);
    window.dispatchEvent(new Event('resize'));

    expect(sentReasons()).toEqual(['zoom-change']);
  });

  it('replays the reset zoom level as one conversation zoom step', () => {
    setDpr(1.1);
    window.dispatchEvent(new Event('resize'));

    guard.handlePageZoomReset('{"previousZoomLevel":0.5227}');

    expect(stepChatZoom).toHaveBeenCalledWith(1);
  });

  it('steps out when the gesture had zoomed the page out', () => {
    setDpr(0.9);
    window.dispatchEvent(new Event('resize'));

    guard.handlePageZoomReset({ previousZoomLevel: -0.3 });

    expect(stepChatZoom).toHaveBeenCalledWith(-1);
  });

  it('ignores resets of an already neutral page zoom', () => {
    setDpr(1.1);
    window.dispatchEvent(new Event('resize'));

    guard.handlePageZoomReset('{"previousZoomLevel":0}');

    expect(stepChatZoom).not.toHaveBeenCalled();
  });

  it('ignores malformed replies', () => {
    ['not json', '{}', '{"previousZoomLevel":"1"}', '{"previousZoomLevel":null}'].forEach((payload, index) => {
      setDpr(1.1 + index * 0.1);
      window.dispatchEvent(new Event('resize'));

      guard.handlePageZoomReset(payload);
    });

    expect(stepChatZoom).not.toHaveBeenCalled();
  });

  it('only clears a zoom persisted by an earlier session at startup', () => {
    window.dispatchEvent(new Event(BRIDGE_READY_EVENT));
    expect(sentReasons()).toEqual(['startup']);

    guard.handlePageZoomReset('{"previousZoomLevel":2.3}');

    expect(stepChatZoom).not.toHaveBeenCalled();
  });

  it('collapses changes that arrive while a request is in flight', () => {
    setDpr(1.1);
    window.dispatchEvent(new Event('resize'));
    setDpr(1.2);
    window.dispatchEvent(new Event('resize'));
    expect(sentReasons()).toEqual(['zoom-change']);

    guard.handlePageZoomReset('{"previousZoomLevel":0.4}');

    setDpr(1.3);
    window.dispatchEvent(new Event('resize'));
    expect(sentReasons()).toEqual(['zoom-change', 'zoom-change']);
  });

  it('recovers when Java never replies', () => {
    vi.useFakeTimers();
    setDpr(1.1);
    window.dispatchEvent(new Event('resize'));

    vi.advanceTimersByTime(2000);

    setDpr(1.2);
    window.dispatchEvent(new Event('resize'));
    expect(sentReasons()).toEqual(['zoom-change', 'zoom-change']);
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
    expect(sentReasons()).toEqual(['zoom-change']);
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
