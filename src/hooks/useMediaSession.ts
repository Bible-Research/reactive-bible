import { useCallback, useEffect, useRef } from 'react';
import { Capacitor } from '@capacitor/core';
import {
  MediaSession as NativeMediaSession,
} from '@capgo/capacitor-media-session';
import type {
  MediaSessionAction as NativeAction,
} from '@capgo/capacitor-media-session';
import {
  dispatchMediaAction,
  isValidPosition,
  type MediaSessionControls,
  type MediaSessionDetails,
  type MediaSessionMetadata,
  type MediaSessionPosition,
} from '../utils/mediaSession';
import { captureHandledWarning } from '../utils/errorReporter';
import { isIOS } from '../utils/platform';
import i18n from '../i18n';

export type {
  MediaSessionControls,
  MediaSessionMetadata,
  MediaSessionPosition,
} from '../utils/mediaSession';

/**
 * Single, centralized owner of the global `navigator.mediaSession`.
 *
 * Why this hook exists:
 * Previously two independent systems (chapter playback in `Audio.tsx` and
 * playlist playback in `useAudioPlaylist.ts`) both wrote to the single global
 * `navigator.mediaSession`. In playlist mode no action handlers were ever
 * registered, so lock-screen buttons fell through to the WebView default and
 * desynced from Howler's JS-managed <audio>. Action handlers also inline
 * `await`-ed playback promises that can hang while the tab is frozen, which
 * blocked the handler from returning and triggered Android ANR crashes.
 *
 * Design rules (critical for background stability on Android / Samsung):
 * 1. Register action handlers once per active session and re-apply them
 *    (idempotently) when playback actually starts, since iOS ignores
 *    handlers set before the element is Now Playing; on iOS the seek
 *    actions are left unregistered so previous/next stay the forward/back
 *    controls. Read the latest callbacks from a ref so we never
 *    re-register on every render (avoids churn while backgrounded).
 * 2. Every handler is synchronous and fire-and-forget. It must return
 *    immediately and must never throw. Actual playback work is detached.
 * 3. Every MediaSession API call is wrapped in try/catch because some Android
 *    WebView versions throw `NotSupportedError` for certain actions.
 *
 * In the Capacitor shell the same calls are mirrored to the native
 * Android MediaSession via @capgo/capacitor-media-session, so the
 * lock-screen media notification and hardware buttons keep working
 * even when the WebView's own media session is not surfaced by the OS.
 */

export interface UseMediaSessionParams {
  /** True when there is active audio to control. */
  active: boolean;
  isPlaying: boolean;
  metadata: MediaSessionMetadata | null;
  controls: MediaSessionControls;
  getPosition?: () => MediaSessionPosition | null;
  /**
   * Subscribes to "audio actually started playing" (Howler
   * `play`); returns an unsubscribe. The web handlers are
   * re-applied on every callback. Keep the identity stable
   * (memoize on the Howl) to avoid needless resubscribes.
   */
  subscribePlaybackStart?: (cb: () => void) => () => void;
}

const isSupported = (): boolean =>
  typeof navigator !== 'undefined' && 'mediaSession' in navigator;

const isNative = (): boolean => {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
};

// Native plugin calls are best-effort — a rejected call is
// reported once per call as a warning-level native-bridge
// event. Deduping matters: position-state ticks fire every
// second, so an always-failing call on an old WebView would
// otherwise spam an event per tick; keying on the call alone
// also bounds the set if error messages vary.
const reportedNativeCalls = new Set<string>();
const reportNativeCall =
  (call: string) =>
  (err: unknown): void => {
    if (reportedNativeCalls.has(call)) return;
    reportedNativeCalls.add(call);
    captureHandledWarning(
      `Native media session call failed: ${call}`,
      'native-bridge',
      { call, error: String(err) },
    );
  };

const safeSetHandler = (
  action: MediaSessionAction,
  handler: MediaSessionActionHandler | null,
): void => {
  try {
    navigator.mediaSession.setActionHandler(action, handler);
  } catch {
    // Action unsupported on this platform; safe to ignore.
  }
};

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

export const useMediaSession = ({
  active,
  isPlaying,
  metadata,
  controls,
  getPosition,
  subscribePlaybackStart,
}: UseMediaSessionParams): void => {
  // Keep latest callbacks/data in refs so handlers register only once.
  const controlsRef = useRef(controls);
  const getPositionRef = useRef(getPosition);

  useEffect(() => {
    controlsRef.current = controls;
  }, [controls]);

  useEffect(() => {
    getPositionRef.current = getPosition;
  }, [getPosition]);

  // Push the latest position to the OS. Stable identity (reads from refs) so
  // it can be called from action handlers without re-registering them.
  const updatePositionState = useCallback(() => {
    const pos = getPositionRef.current?.();
    if (!isValidPosition(pos)) return;
    const { duration, position, playbackRate = 1 } = pos;
    if (isSupported()) {
      try {
        navigator.mediaSession.setPositionState({
          duration,
          playbackRate,
          position,
        });
      } catch {
        // ignore invalid position states
      }
    }
    if (isNative()) {
      void NativeMediaSession.setPositionState({
        duration,
        playbackRate,
        position,
      }).catch(reportNativeCall('setPositionState'));
    }
  }, []);

  // Shared dispatch used by both the web Media Session handlers and
  // the native plugin handlers. Must return immediately and never
  // throw: prevents Android ANR. Stable identity (reads refs).
  const dispatch = useCallback(
    (
      action: MediaSessionAction,
      details: MediaSessionDetails,
    ): void =>
      dispatchMediaAction(
        action,
        details,
        controlsRef.current,
        updatePositionState,
      ),
    [updatePositionState],
  );

  // (Re)register the web handlers. Idempotent: setActionHandler
  // replaces any existing handler, so calling this repeatedly
  // never double-fires an action. iOS seek actions are set to
  // null (not registered) so previous/next stay the forward/back
  // controls instead of iOS favoring +/-10s skips.
  const applyHandlers = useCallback(() => {
    const wrap = (
      action: MediaSessionAction,
    ): MediaSessionActionHandler => (details) =>
      dispatch(action, details);

    safeSetHandler('play', wrap('play'));
    safeSetHandler('pause', wrap('pause'));
    safeSetHandler('stop', wrap('stop'));
    safeSetHandler('previoustrack', wrap('previoustrack'));
    safeSetHandler('nexttrack', wrap('nexttrack'));
    if (isIOS()) {
      safeSetHandler('seekbackward', null);
      safeSetHandler('seekforward', null);
    } else {
      safeSetHandler('seekbackward', wrap('seekbackward'));
      safeSetHandler('seekforward', wrap('seekforward'));
    }
    safeSetHandler('seekto', wrap('seekto'));
  }, [dispatch]);

  // Register action handlers for the active session.
  useEffect(() => {
    if (!active) return;
    const native = isNative();
    if (!isSupported() && !native) return;

    // Web handlers are skipped in the Capacitor shell: the
    // native plugin owns action dispatch there, and registering
    // both can double-fire seekBy/nexttrack when the OS also
    // surfaces the WebView's media session.
    if (isSupported() && !native) {
      applyHandlers();
    }

    if (native) {
      ALL_ACTIONS.forEach((action) => {
        void NativeMediaSession.setActionHandler(
          { action: action as NativeAction },
          (details) => dispatch(action, details),
        ).catch(reportNativeCall('setActionHandler'));
      });
    }

    return () => {
      if (isSupported() && !native) {
        ALL_ACTIONS.forEach((a) => safeSetHandler(a, null));
      }
      if (native) {
        ALL_ACTIONS.forEach((action) => {
          void NativeMediaSession.setActionHandler(
            { action: action as NativeAction },
            null,
          ).catch(reportNativeCall('setActionHandler'));
        });
      }
    };
  }, [active, applyHandlers, dispatch]);

  // iOS ignores handlers registered before the <audio> element is
  // actually playing (Now Playing), so re-apply them each time
  // playback starts. Web only; the native plugin path is untouched.
  useEffect(() => {
    if (!active || !subscribePlaybackStart) return;
    if (!isSupported() || isNative()) return;
    return subscribePlaybackStart(applyHandlers);
  }, [active, subscribePlaybackStart, applyHandlers]);

  // Metadata sync (only when the displayed values actually change).
  useEffect(() => {
    if (!active || !metadata) {
      if (isSupported()) {
        try {
          navigator.mediaSession.metadata = null;
        } catch {
          // ignore
        }
      }
      // Clear the native notification's stale track info too —
      // the plugin has no clearMetadata, so write an empty one.
      if (isNative()) {
        void NativeMediaSession.setMetadata({
          title: '',
          artist: '',
          album: '',
          artwork: [],
        }).catch(reportNativeCall('setMetadata'));
      }
      return;
    }
    if (isSupported()) {
      try {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: metadata.title,
          artist: metadata.artist,
          album: metadata.album ?? i18n.t('app.audioAlbum'),
          artwork: metadata.artwork,
        });
      } catch (err) {
        console.warn('MediaSession metadata error:', err);
      }
    }
    if (isNative()) {
      void NativeMediaSession.setMetadata({
        title: metadata.title,
        artist: metadata.artist,
        album: metadata.album ?? i18n.t('app.audioAlbum'),
        artwork: metadata.artwork,
      }).catch(reportNativeCall('setMetadata'));
    }
    // Intentionally key on primitive fields, not the `metadata` object
    // identity, so a new object with identical values does not re-run this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    active,
    metadata?.title,
    metadata?.artist,
    metadata?.album,
  ]);

  // Playback state sync.
  useEffect(() => {
    const state = !active ? 'none' : isPlaying ? 'playing' : 'paused';
    if (isSupported()) {
      try {
        navigator.mediaSession.playbackState = state;
      } catch {
        // ignore
      }
    }
    if (isNative()) {
      void NativeMediaSession.setPlaybackState({
        playbackState: state,
      }).catch(reportNativeCall('setPlaybackState'));
    }
  }, [active, isPlaying]);

  // Position state sync: lightweight 1s poll while playing. Reads the latest
  // position from a ref so this effect never re-registers on track changes.
  useEffect(() => {
    if ((!isSupported() && !isNative()) || !active) return;

    updatePositionState();
    if (!isPlaying) return;
    const timer = setInterval(updatePositionState, 1000);
    return () => clearInterval(timer);
  }, [active, isPlaying, updatePositionState]);
};
