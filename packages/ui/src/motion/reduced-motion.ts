/**
 * Reduced motion (design 6.4): one switch. The setting (System, Reduce or Full; System by
 * default) lives in a cookie and is applied on the server as `data-motion` on `<html>`, so it
 * works on a shared streaming PC whose OS setting the streamer doesn't control. CSS reads it
 * through the motion tokens; every JS animation asks `reducedMotion()` and, when it says so,
 * renders its end state.
 */
export const MOTION_COOKIE = 'sp_motion';
export const MOTION_SETTINGS = ['system', 'reduce', 'full'] as const;
export type MotionSetting = (typeof MOTION_SETTINGS)[number];
export const DEFAULT_MOTION: MotionSetting = 'system';

/** The setting a cookie value names, or System for anything else. */
export function motionFromCookie(value: string | undefined): MotionSetting {
  return (MOTION_SETTINGS as readonly string[]).includes(value ?? '')
    ? (value as MotionSetting)
    : DEFAULT_MOTION;
}

/** The cookie that stores a setting for a year, for every path. */
export function motionCookie(setting: MotionSetting, secure: boolean): string {
  return [
    `${MOTION_COOKIE}=${setting}`,
    'Path=/',
    `Max-Age=${365 * 24 * 3600}`,
    'SameSite=Lax',
    ...(secure ? ['Secure'] : []),
  ].join('; ');
}

const QUERY = '(prefers-reduced-motion: reduce)';

/**
 * True when motion should stop: `data-motion="reduce"`, or `"system"` (or none) while the OS asks
 * for reduced motion. Outside a browser there is nothing to animate, so it says true.
 */
export function reducedMotion(): boolean {
  if (typeof document === 'undefined' || typeof window === 'undefined') return true;
  const setting = document.documentElement.dataset.motion;
  if (setting === 'reduce') return true;
  if (setting === 'full') return false;
  return window.matchMedia?.(QUERY).matches ?? false;
}

/** Calls `listener` whenever the answer of `reducedMotion()` may have changed. */
export function onReducedMotionChange(listener: () => void): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return () => undefined;
  const media = window.matchMedia?.(QUERY);
  media?.addEventListener('change', listener);
  const observer = new MutationObserver(listener);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-motion'],
  });
  return () => {
    media?.removeEventListener('change', listener);
    observer.disconnect();
  };
}
