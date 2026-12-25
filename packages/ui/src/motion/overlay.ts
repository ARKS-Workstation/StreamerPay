import { duration, move } from '../../tokens';
import { easingCss } from './easing';

/**
 * The stream overlay's alert and counter (design 6.2, 8.3), on the Web Animations API. A stream has
 * no viewer whose setting for reduced motion could be asked, so they follow the streamer's own "Calm
 * alerts" (6.4). Travel is in rem: the overlay's root is 16px on a 1080p source and grows with it.
 * Nothing here needs React, so that the overlay's small script can have it.
 */
const [, , , MOVE_12, MOVE_24] = move;
const rem = (pixels: number) => `${pixels / 16}rem`;

/** Overlay options: Calm alerts (8.3) fade without travel. The overlay ignores the OS setting. */
export interface OverlayMotion {
  calm: boolean;
}

/**
 * The overlay's sale alert enters: the panel fades in and travels 24px up with a snap, then its
 * accent rule grows to full height. Calm: a fade only.
 */
export function overlayAlertEnter(
  panel: HTMLElement,
  rule: HTMLElement,
  { calm }: OverlayMotion,
): Animation[] {
  if (calm) {
    return [
      panel.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: duration.m,
        easing: easingCss('out'),
        fill: 'both',
      }),
    ];
  }
  return [
    panel.animate(
      [
        { opacity: 0, transform: `translateY(${rem(MOVE_24)})` },
        { opacity: 1, transform: 'none' },
      ],
      { duration: duration.l, easing: easingCss('snap'), fill: 'both' },
    ),
    rule.animate([{ transform: 'scaleY(0)' }, { transform: 'scaleY(1)' }], {
      duration: duration.m,
      delay: 120,
      easing: easingCss('out'),
      fill: 'both',
    }),
  ];
}

/** The overlay's sale alert leaves: a fade and 12px down. Calm: a fade only. */
export function overlayAlertExit(panel: HTMLElement, { calm }: OverlayMotion): Animation[] {
  const to = calm ? { opacity: 0 } : { opacity: 0, transform: `translateY(${rem(MOVE_12)})` };
  return [
    panel.animate([{ opacity: 1, transform: 'none' }, to], {
      duration: duration.m,
      easing: easingCss('in'),
      fill: 'both',
    }),
  ];
}

/**
 * The overlay counter ticks: the old digit rolls up and out, the new one in from below, one line
 * height. Calm: an instant swap (no animation).
 */
export function rollDigit(
  outgoing: HTMLElement,
  incoming: HTMLElement,
  { calm }: OverlayMotion,
): Animation[] {
  if (calm) return [];
  const options = { duration: duration.m, easing: easingCss('out'), fill: 'both' as const };
  return [
    outgoing.animate(
      [
        { transform: 'none', opacity: 1 },
        { transform: 'translateY(-100%)', opacity: 0 },
      ],
      options,
    ),
    incoming.animate(
      [
        { transform: 'translateY(100%)', opacity: 0 },
        { transform: 'none', opacity: 1 },
      ],
      options,
    ),
  ];
}
