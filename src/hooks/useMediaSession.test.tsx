import {
  describe, it, expect, vi, beforeEach, afterEach,
} from 'vitest';
import { renderHook } from '@testing-library/react';
import {
  useMediaSession,
  type MediaSessionMetadata,
  type MediaSessionPosition,
  type UseMediaSessionParams,
} from './useMediaSession';
import * as platform from '../utils/platform';
import {
  stubMediaSession,
  type MediaSessionStub,
} from '../__tests__/mocks/mediaSession';

const ALL_ACTIONS: MediaSessionAction[] = [
  'play',
  'pause',
  'stop',
  'previoustrack',
  'nexttrack',
  'seekbackward',
  'seekforward',
  'seekto',
];

const makeControls = () => ({
  play: vi.fn(),
  pause: vi.fn(),
  stop: vi.fn(),
  nextTrack: vi.fn(),
  previousTrack: vi.fn(),
  seekTo: vi.fn(),
  seekBy: vi.fn(),
});

class FakeMediaMetadata {
  title: string;
  artist: string;
  album: string;
  constructor(init: MediaMetadataInit) {
    this.title = init.title ?? '';
    this.artist = init.artist ?? '';
    this.album = init.album ?? '';
  }
}

const MAC_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ' +
  'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 ' +
  'Safari/605.1.15';

const METADATA: MediaSessionMetadata = {
  title: 'John 3',
  artist: 'English Test Version',
  album: 'Bible Audio',
};

vi.mock('../utils/platform', async () => {
  const actual = await vi.importActual<
    typeof import('../utils/platform')
  >('../utils/platform');
  return { ...actual, isIOS: vi.fn(() => false) };
});

let session: MediaSessionStub;

const setup = (
  overrides: Partial<UseMediaSessionParams> = {},
) =>
  renderHook(
    (props: UseMediaSessionParams) => useMediaSession(props),
    {
      initialProps: {
        active: true,
        isPlaying: true,
        metadata: null,
        controls: makeControls(),
        ...overrides,
      },
    },
  );

const dispatch = (
  action: MediaSessionAction,
  details: Partial<MediaSessionActionDetails> = {},
) => {
  session.handlers.get(action)?.({ action, ...details });
};

describe('useMediaSession', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(platform.isIOS).mockReturnValue(false);
    session = stubMediaSession();
    vi.stubGlobal('MediaMetadata', FakeMediaMetadata);
  });

  afterEach(() => {
    session.restore();
    vi.unstubAllGlobals();
  });

  it('registers every action handler while active', () => {
    setup();
    for (const action of ALL_ACTIONS) {
      expect(session.handlers.has(action)).toBe(true);
    }
  });

  it('registers nothing while inactive', () => {
    setup({ active: false });
    expect(session.handlers.size).toBe(0);
  });

  it('clears all handlers when the session goes inactive', () => {
    const { rerender } = setup();
    expect(session.handlers.size).toBe(ALL_ACTIONS.length);

    rerender({
      active: false,
      isPlaying: false,
      metadata: null,
      controls: makeControls(),
    });
    expect(session.handlers.size).toBe(0);
  });

  it('dispatches play/pause/stop to controls', () => {
    const controls = makeControls();
    setup({ controls });
    dispatch('play');
    dispatch('pause');
    dispatch('stop');
    expect(controls.play).toHaveBeenCalledTimes(1);
    expect(controls.pause).toHaveBeenCalledTimes(1);
    expect(controls.stop).toHaveBeenCalledTimes(1);
  });

  it('falls back to pause when controls lack stop', () => {
    const { play, pause, seekBy, seekTo } = makeControls();
    setup({ controls: { play, pause, seekBy, seekTo } });
    dispatch('stop');
    expect(pause).toHaveBeenCalledTimes(1);
    expect(seekBy).not.toHaveBeenCalled();
  });

  it('falls back to seekBy(±10) without track controls', () => {
    const { play, pause, seekBy, seekTo } = makeControls();
    setup({ controls: { play, pause, seekBy, seekTo } });
    dispatch('nexttrack');
    dispatch('previoustrack');
    expect(seekBy).toHaveBeenCalledWith(10);
    expect(seekBy).toHaveBeenCalledWith(-10);
  });

  it('dispatches real track controls when provided', () => {
    const controls = makeControls();
    setup({ controls });
    dispatch('nexttrack');
    dispatch('previoustrack');
    expect(controls.nextTrack).toHaveBeenCalledTimes(1);
    expect(controls.previousTrack).toHaveBeenCalledTimes(1);
    expect(controls.seekBy).not.toHaveBeenCalled();
  });

  it('seeks backward/forward by details.seekOffset', () => {
    const controls = makeControls();
    setup({ controls });
    dispatch('seekbackward', { seekOffset: 15 });
    dispatch('seekforward', { seekOffset: 30 });
    dispatch('seekbackward');
    expect(controls.seekBy).toHaveBeenCalledWith(-15);
    expect(controls.seekBy).toHaveBeenCalledWith(30);
    // Missing offset defaults to 10.
    expect(controls.seekBy).toHaveBeenCalledWith(-10);
  });

  it('seekto only fires with a numeric seekTime', () => {
    const controls = makeControls();
    setup({ controls });
    dispatch('seekto', { seekTime: 42 });
    dispatch('seekto', { fastSeek: true });
    // Some platforms report a null seekTime — must be ignored.
    dispatch('seekto', {
      seekTime: null as unknown as number,
    });
    expect(controls.seekTo).toHaveBeenCalledTimes(1);
    expect(controls.seekTo).toHaveBeenCalledWith(42);
  });

  it('never throws — handler errors are caught and logged', () => {
    const warn = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);
    const controls = makeControls();
    controls.play.mockImplementation(() => {
      throw new Error('boom');
    });
    setup({ controls });
    expect(() => dispatch('play')).not.toThrow();
    expect(warn).toHaveBeenCalledWith(
      'MediaSession handler error:',
      expect.any(Error),
    );
    warn.mockRestore();
  });

  it('uses the latest controls after a rerender', () => {
    const first = makeControls();
    const second = makeControls();
    const { rerender } = setup({ controls: first });
    rerender({
      active: true,
      isPlaying: true,
      metadata: null,
      controls: second,
    });
    dispatch('play');
    expect(first.play).not.toHaveBeenCalled();
    expect(second.play).toHaveBeenCalledTimes(1);
  });

  it('sets metadata while active and clears it when inactive',
    () => {
      const { rerender } = setup({ metadata: METADATA });
      expect(navigator.mediaSession.metadata?.title).toBe(
        'John 3',
      );
      expect(navigator.mediaSession.metadata?.artist).toBe(
        'English Test Version',
      );

      rerender({
        active: false,
        isPlaying: false,
        metadata: null,
        controls: makeControls(),
      });
      expect(navigator.mediaSession.metadata).toBeNull();
    },
  );

  it('tracks playbackState from active/isPlaying', () => {
    const { rerender } = setup();
    expect(navigator.mediaSession.playbackState).toBe('playing');

    rerender({
      active: true,
      isPlaying: false,
      metadata: null,
      controls: makeControls(),
    });
    expect(navigator.mediaSession.playbackState).toBe('paused');

    rerender({
      active: false,
      isPlaying: false,
      metadata: null,
      controls: makeControls(),
    });
    expect(navigator.mediaSession.playbackState).toBe('none');
  });

  describe('iOS seek handlers', () => {
    const SEEK: MediaSessionAction[] = [
      'seekbackward',
      'seekforward',
    ];

    it('keeps all eight handlers on non-iOS', () => {
      setup();
      expect(session.handlers.size).toBe(ALL_ACTIONS.length);
      for (const action of ALL_ACTIONS) {
        expect(session.handlers.has(action)).toBe(true);
      }
    });

    it('omits seekbackward/seekforward on iOS', () => {
      vi.mocked(platform.isIOS).mockReturnValue(true);
      setup();
      for (const action of SEEK) {
        expect(session.handlers.has(action)).toBe(false);
      }
      for (const action of ALL_ACTIONS) {
        if (SEEK.includes(action)) continue;
        expect(session.handlers.has(action)).toBe(true);
      }
    });

    describe('iPadOS detection', () => {
      const keys = [
        'userAgent',
        'platform',
        'maxTouchPoints',
      ] as const;
      const originals = keys.map(
        (key) =>
          [
            key,
            Object.getOwnPropertyDescriptor(
              window.navigator,
              key,
            ),
          ] as const,
      );

      afterEach(() => {
        for (const [key, desc] of originals) {
          if (desc) {
            Object.defineProperty(window.navigator, key, desc);
          } else {
            delete (
              window.navigator as unknown as Record<
                string,
                unknown
              >
            )[key];
          }
        }
      });

      it('treats iPadOS (Mac UA + multi-touch) as iOS', async () => {
        // Run the REAL isIOS() against a desktop-class iPad
        // navigator instead of a reimplementation.
        const actual = await vi.importActual<
          typeof import('../utils/platform')
        >('../utils/platform');
        vi.mocked(platform.isIOS).mockImplementation(
          actual.isIOS,
        );
        const stub = (key: string, value: unknown) =>
          Object.defineProperty(window.navigator, key, {
            configurable: true,
            value,
          });
        stub('userAgent', MAC_UA);
        stub('platform', 'MacIntel');
        stub('maxTouchPoints', 5);

        setup();
        expect(session.handlers.has('seekbackward')).toBe(false);
        expect(session.handlers.has('seekforward')).toBe(false);
        expect(session.handlers.has('nexttrack')).toBe(true);
      });
    });

    it('still dispatches next/previous on iOS', () => {
      vi.mocked(platform.isIOS).mockReturnValue(true);
      const controls = makeControls();
      setup({ controls });
      dispatch('nexttrack');
      dispatch('previoustrack');
      expect(controls.nextTrack).toHaveBeenCalledTimes(1);
      expect(controls.previousTrack).toHaveBeenCalledTimes(1);
    });
  });

  describe('subscribePlaybackStart', () => {
    const makeSubscribe = () => {
      const listeners = new Set<() => void>();
      const unsubscribe = vi.fn();
      const subscribe = vi.fn((cb: () => void) => {
        listeners.add(cb);
        return () => {
          unsubscribe();
          listeners.delete(cb);
        };
      });
      const fire = () => listeners.forEach((cb) => cb());
      return { subscribe, fire, unsubscribe, listeners };
    };

    it('re-registers handlers cleared before playback start', () => {
      const { subscribe, fire } = makeSubscribe();
      setup({ subscribePlaybackStart: subscribe });
      expect(subscribe).toHaveBeenCalledTimes(1);

      session.handlers.clear();
      fire();
      expect(session.handlers.size).toBe(ALL_ACTIONS.length);
    });

    it('re-applies the iOS rule on playback start', () => {
      vi.mocked(platform.isIOS).mockReturnValue(true);
      const { subscribe, fire } = makeSubscribe();
      setup({ subscribePlaybackStart: subscribe });
      session.handlers.clear();
      fire();
      expect(session.handlers.has('seekbackward')).toBe(false);
      expect(session.handlers.has('seekforward')).toBe(false);
      expect(session.handlers.has('play')).toBe(true);
    });

    it('never double-fires an action after re-applying', () => {
      const controls = makeControls();
      const { subscribe, fire } = makeSubscribe();
      setup({ controls, subscribePlaybackStart: subscribe });
      fire();
      fire();
      dispatch('play');
      dispatch('nexttrack');
      expect(controls.play).toHaveBeenCalledTimes(1);
      expect(controls.nextTrack).toHaveBeenCalledTimes(1);
    });

    it('re-applied handlers use the latest controls', () => {
      const first = makeControls();
      const second = makeControls();
      const { subscribe, fire } = makeSubscribe();
      const { rerender } = setup({
        controls: first,
        subscribePlaybackStart: subscribe,
      });
      rerender({
        active: true,
        isPlaying: true,
        metadata: null,
        controls: second,
        subscribePlaybackStart: subscribe,
      });
      fire();
      dispatch('pause');
      expect(first.pause).not.toHaveBeenCalled();
      expect(second.pause).toHaveBeenCalledTimes(1);
    });

    it('does not throw when the platform rejects a handler', () => {
      const { subscribe, fire } = makeSubscribe();
      setup({ subscribePlaybackStart: subscribe });
      // Only 'stop' is rejected; the rest must still register.
      vi.spyOn(
        navigator.mediaSession,
        'setActionHandler',
      ).mockImplementation((action, handler) => {
        if (action === 'stop') {
          throw new Error('NotSupportedError');
        }
        if (handler === null) {
          session.handlers.delete(action);
        } else {
          session.handlers.set(action, handler);
        }
      });
      expect(() => fire()).not.toThrow();
      for (const action of ALL_ACTIONS) {
        if (action === 'stop') continue;
        expect(session.handlers.has(action)).toBe(true);
      }
    });

    it('unsubscribes on unmount and when going inactive', () => {
      const { subscribe, unsubscribe, listeners } =
        makeSubscribe();
      const { rerender, unmount } = setup({
        subscribePlaybackStart: subscribe,
      });
      expect(listeners.size).toBe(1);

      rerender({
        active: false,
        isPlaying: false,
        metadata: null,
        controls: makeControls(),
        subscribePlaybackStart: subscribe,
      });
      expect(unsubscribe).toHaveBeenCalledTimes(1);
      expect(listeners.size).toBe(0);

      unmount();
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    });

    it('does not subscribe while inactive', () => {
      const { subscribe } = makeSubscribe();
      setup({ active: false, subscribePlaybackStart: subscribe });
      expect(subscribe).not.toHaveBeenCalled();
    });
  });

  describe('setPositionState validation', () => {
    const valid: MediaSessionPosition = {
      duration: 60,
      position: 12,
      playbackRate: 1,
    };

    it('pushes a valid position on registration', () => {
      setup({ getPosition: () => valid });
      expect(session.positionStates).toContainEqual({
        duration: 60,
        playbackRate: 1,
        position: 12,
      });
    });

    it('refuses invalid positions', () => {
      const cases: (MediaSessionPosition | null)[] = [
        null,
        { duration: 0, position: 0 },
        { duration: 60, position: -1 },
        { duration: 60, position: 61 },
        { duration: 60, position: Number.NaN },
      ];
      for (const pos of cases) {
        session.positionStates.length = 0;
        const { unmount } = setup({ getPosition: () => pos });
        expect(session.positionStates).toEqual([]);
        unmount();
      }
    });

    it('pushes position after seek dispatches', () => {
      const controls = makeControls();
      setup({ controls, getPosition: () => valid });
      session.positionStates.length = 0;
      dispatch('seekforward', { seekOffset: 10 });
      expect(session.positionStates.length).toBeGreaterThan(0);
    });
  });
});
