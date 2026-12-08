'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { duration, easing } from '../../tokens';
import { formatMoney } from '../format';
import { cubicBezier } from './animate';
import { reducedMotion } from './reduced-motion';

/**
 * The earnings count-up (design 6.2, 12.4): a money figure that rose since this device last saw
 * it counts from the last-seen value to the new one (`xl`, ease-out, after 200ms), with a "+$7.62"
 * chip beside it. Last-seen values live in localStorage under one key per creator and figure,
 * written once the figure renders; with none stored, there is no count-up. It only ever counts
 * up, never in a background tab, and under reduced motion shows the final value at once (the
 * chip still appears).
 */

const easeOut = cubicBezier(...easing.out);
const START_DELAY_MS = 200;
const useBrowserLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

const readStored = (key: string): bigint | null => {
  try {
    const raw = window.localStorage.getItem(key);
    return raw !== null && /^-?\d{1,30}$/.test(raw) ? BigInt(raw) : null;
  } catch {
    return null;
  }
};

const store = (key: string, value: bigint) => {
  try {
    window.localStorage.setItem(key, value.toString());
  } catch {
    // Private mode or storage full: the next visit simply shows no count-up.
  }
};

export interface CountUpState {
  /** The value to show now. */
  value: bigint;
  /** How much it rose since this device last saw it; 0n when it did not. */
  delta: bigint;
}

export function useCountUp(target: bigint, storageKey: string): CountUpState {
  const [state, setState] = useState<CountUpState>({ value: target, delta: 0n });
  // The last-seen value, read once per figure and value: an effect that runs twice (React's
  // development checks, a remount) must not read back what its first run stored.
  const seen = useRef<{ key: string; last: bigint | null } | null>(null);

  useBrowserLayoutEffect(() => {
    const key = `${storageKey}\u0000${target}`;
    if (seen.current?.key !== key) seen.current = { key, last: readStored(storageKey) };
    const last = seen.current.last;
    store(storageKey, target);
    if (last === null || target <= last) {
      setState({ value: target, delta: 0n });
      return;
    }
    const delta = target - last;
    if (reducedMotion() || document.visibilityState !== 'visible') {
      setState({ value: target, delta });
      return;
    }
    setState({ value: last, delta });
    let frame = 0;
    let started: number | null = null;
    const span = Number(delta);
    const finish = () => {
      cancelAnimationFrame(frame);
      setState({ value: target, delta });
    };
    const step = (now: number) => {
      started ??= now;
      const elapsed = now - started - START_DELAY_MS;
      if (elapsed >= duration.xl) {
        finish();
        return;
      }
      if (elapsed > 0) {
        const progress = easeOut(elapsed / duration.xl);
        setState({ value: last + BigInt(Math.round(span * progress)), delta });
      }
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    // A tab put in the background finishes at once: no count-up nobody sees.
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') finish();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [target, storageKey]);

  return state;
}

/**
 * A money figure that counts up. Assistive tech reads only the final value: the moving digits and
 * the delta chip are hidden from it.
 */
export function CountUp({
  cents,
  storageKey,
  className,
}: {
  cents: bigint;
  storageKey: string;
  className?: string;
}) {
  const { value, delta } = useCountUp(cents, storageKey);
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
