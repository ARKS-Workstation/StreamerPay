'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { duration, easing } from '../../tokens';
import { formatMoney } from '../format';
import { cubicBezier } from './animate';
import { reducedMotion } from './reduced-motion';

/**
 * The earnings count-up (design 6.2, 12.4): a money figure that rose since its reader last saw it
 * counts from what they saw to the new value (`xl`, ease-out, after 200ms), with a "+$7.62" chip
 * beside it. Whoever draws the figure says what was seen: nothing of it is kept in the browser
 * (Cookie Notice 4.1), and with nothing seen there is no count-up. It only ever counts up, never in
 * a background tab, and under reduced motion shows the final value at once (the chip still appears).
 */

const easeOut = cubicBezier(...easing.out);
const START_DELAY_MS = 200;
const useBrowserLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

export interface CountUpState {
  /** The value to show now. */
  value: bigint;
  /** How much it rose since it was last seen; 0n when it did not. */
  delta: bigint;
}

/**
 * `seen`: what its reader last saw, null when they saw nothing yet. It counts for the value that the
 * figure comes with. When that changes while the page is open, they have seen the one before it.
 */
export function useCountUp(target: bigint, seen: bigint | null): CountUpState {
  const [state, setState] = useState<CountUpState>({ value: target, delta: 0n });
  const [atFirst] = useState(seen);
  // An effect that runs twice for one value (React's development checks) starts at the same place.
  const step = useRef<{ from: bigint | null; to: bigint } | null>(null);

  useBrowserLayoutEffect(() => {
    if (step.current?.to !== target) {
      step.current = { from: step.current ? step.current.to : atFirst, to: target };
    }
    const { from } = step.current;
    if (from === null || target <= from) {
      setState({ value: target, delta: 0n });
      return;
    }
    const delta = target - from;
    if (reducedMotion() || document.visibilityState !== 'visible') {
      setState({ value: target, delta });
      return;
    }
    setState({ value: from, delta });
    let frame = 0;
    let started: number | null = null;
    const span = Number(delta);
    const finish = () => {
      cancelAnimationFrame(frame);
      setState({ value: target, delta });
    };
    const draw = (now: number) => {
      started ??= now;
      const elapsed = now - started - START_DELAY_MS;
      if (elapsed >= duration.xl) {
        finish();
        return;
      }
      if (elapsed > 0) {
        const progress = easeOut(elapsed / duration.xl);
        setState({ value: from + BigInt(Math.round(span * progress)), delta });
      }
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    // A tab put in the background finishes at once: no count-up nobody sees.
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') finish();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [target, atFirst]);

  return state;
}

/**
 * A money figure that counts up. Assistive tech reads only the final value: the moving digits and
 * the delta chip are hidden from it.
 */
export function CountUp({
  cents,
  seen,
  className,
}: {
  cents: bigint;
  /** What its reader last saw of it, null when nothing yet. */
  seen: bigint | null;
  className?: string;
}) {
  const { value, delta } = useCountUp(cents, seen);
  return (
    <span className={className}>
      <span aria-hidden="true" data-count-up="value">
        {formatMoney(value)}
      </span>
      <span className="sp-visually-hidden">{formatMoney(cents)}</span>
      {delta > 0n ? (
        <span aria-hidden="true" className="sp-delta" data-count-up="delta">
          {' '}
          {formatMoney(delta, { delta: true })}
        </span>
      ) : null}
    </span>
  );
}
