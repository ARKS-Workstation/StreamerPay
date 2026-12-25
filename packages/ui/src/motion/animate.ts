import { duration, easing, move, scale } from '../../tokens';
import { reducedMotion } from './reduced-motion';

/**
 * The sequenced moments of design 6.2, on the Web Animations API (12.4): the milestone card with
 * its shine and pixel burst, the payout bar, and the overlay's alert and counter. Durations,
 * easings, travel and scale come from the tokens. Each web helper asks `reducedMotion()` first and
 * then plays only what 6.2's last column allows; the overlay ignores it and follows its own Calm
 * alerts setting instead (6.4).
 */

export type EasingName = keyof typeof easing;

/** A token easing as CSS text. */
export const easingCss = (name: EasingName): string => `cubic-bezier(${easing[name].join(', ')})`;

/** A cubic-bezier timing function, for animations driven frame by frame (the count-up). */
export function cubicBezier(x1: number, y1: number, x2: number, y2: number): (t: number) => number {
  const sample = (a: number, b: number, t: number) =>
    3 * a * t * (1 - t) ** 2 + 3 * b * t ** 2 * (1 - t) + t ** 3;
  const slope = (a: number, b: number, t: number) =>
    3 * a * (1 - t) ** 2 + 6 * (b - a) * t * (1 - t) + 3 * (1 - b) * t ** 2;
  return (x) => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    // Newton's method on x(t) = x, then bisection if it stalls.
    let t = x;
    for (let i = 0; i < 8; i += 1) {
      const error = sample(x1, x2, t) - x;
      if (Math.abs(error) < 1e-6) return sample(y1, y2, t);
      const d = slope(x1, x2, t);
      if (Math.abs(d) < 1e-6) break;
      t -= error / d;
    }
    let low = 0;
    let high = 1;
    t = x;
    for (let i = 0; i < 30; i += 1) {
      const value = sample(x1, x2, t);
      if (Math.abs(value - x) < 1e-6) break;
      if (value < x) low = t;
      else high = t;
      t = (low + high) / 2;
    }
    return sample(y1, y2, t);
  };
}

const px = (value: number) => `${value}px`;
const [, MOVE_4, , MOVE_12, MOVE_24] = move;

/**
 * A milestone unlock: the card travels in from the top right with a small overshoot, the icon
 * tile gets one diagonal shine, and eight accent pixels burst from it and fade. Reduced: the card
 * fades in, nothing else.
 */
export function playMilestone(card: HTMLElement, tile?: HTMLElement): Animation[] {
  if (reducedMotion()) {
    return [
      card.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: duration.s,
        easing: easingCss('out'),
        fill: 'both',
      }),
    ];
  }
  const played = [
    card.animate(
      [
        {
          opacity: 0,
          transform: `translateY(-${px(MOVE_12)}) scale(${scale.milestone})`,
        },
        { opacity: 1, transform: 'none' },
      ],
      { duration: duration.l, easing: easingCss('snap'), fill: 'both' },
    ),
  ];
  if (tile) played.push(shine(tile), ...pixelBurst(tile));
  return played;
}

/**
 * One diagonal shine across the tile, clipped to it by its own wrapper, so the burst pixels can
 * still fly outside the tile. The tile must be `position: relative`.
 */
function shine(tile: HTMLElement): Animation {
  const clip = document.createElement('span');
  clip.className = 'sp-shine-clip';
  clip.setAttribute('aria-hidden', 'true');
  const band = document.createElement('span');
  band.className = 'sp-shine';
  clip.append(band);
  tile.append(clip);
  const animation = band.animate(
    [
      { transform: 'translateX(-100%) skewX(-20deg)' },
      { transform: 'translateX(250%) skewX(-20deg)' },
    ],
    { duration: 600, delay: 200, easing: easingCss('out'), fill: 'both' },
  );
  void animation.finished.then(
    () => clip.remove(),
    () => clip.remove(),
  );
  return animation;
}

/** Eight 4px accent pixels burst out from the centre of `tile` and fade (600ms ease-out). */
function pixelBurst(tile: HTMLElement): Animation[] {
  return Array.from({ length: 8 }, (_, i) => {
    const pixel = document.createElement('span');
    pixel.className = 'sp-burst-pixel';
    pixel.setAttribute('aria-hidden', 'true');
    tile.append(pixel);
    const angle = (i * Math.PI) / 4;
    const x = Math.round(Math.cos(angle) * MOVE_24);
    const y = Math.round(Math.sin(angle) * MOVE_24);
    const animation = pixel.animate(
      [
        { opacity: 1, transform: 'translate(-50%, -50%)' },
        { opacity: 0, transform: `translate(calc(-50% + ${px(x)}), calc(-50% + ${px(y)}))` },
      ],
      { duration: 600, delay: 200, easing: easingCss('out'), fill: 'both' },
    );
    void animation.finished.then(
      () => pixel.remove(),
      () => pixel.remove(),
    );
    return animation;
  });
}

/**
 * A payout bar segment grows from its last-seen width to its current one (`transform: scaleX`,
 * origin left), after 200ms. Reduced: the final width at once.
 */
export function growSegment(
  segment: HTMLElement | SVGElement,
  from: number,
  to: number,
): Animation[] {
  segment.style.setProperty('transform', `scaleX(${to})`);
  if (reducedMotion() || from === to) return [];
  return [
    segment.animate([{ transform: `scaleX(${from})` }, { transform: `scaleX(${to})` }], {
      duration: duration.xl,
      delay: 200,
      easing: easingCss('out'),
      fill: 'backwards',
    }),
  ];
}

/** The payout bar's end cap pulses once on reaching the threshold. Reduced: no pulse. */
export function pulseOnce(cap: HTMLElement | SVGElement): Animation[] {
  if (reducedMotion()) return [];
  return [
    cap.animate([{ opacity: 1 }, { opacity: 0.4 }, { opacity: 1 }], {
      duration: duration.l,
      easing: easingCss('standard'),
    }),
  ];
}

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
        { opacity: 0, transform: `translateY(${px(MOVE_24)})` },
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
  const to = calm ? { opacity: 0 } : { opacity: 0, transform: `translateY(${px(MOVE_12)})` };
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

/** The wrong-code shake, replayed on demand (the CSS class alone plays once). */
export function shake(input: HTMLElement): void {
  input.classList.remove('sp-shake');
  // Reading layout restarts the CSS animation when the class comes back.
  void input.offsetWidth;
  input.classList.add('sp-shake');
}

/** Travel for the shake, so callers and tests can see the token it uses. */
export const SHAKE_DISTANCE = MOVE_4;
