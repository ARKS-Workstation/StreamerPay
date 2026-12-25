// @vitest-environment jsdom
import { cleanup, act, render, screen } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { easing, move, scale } from '../../tokens';
import {
  Animated,
  CountUp,
  cubicBezier,
  growSegment,
  motionCookie,
  motionFromCookie,
  onReducedMotionChange,
  overlayAlertEnter,
  overlayAlertExit,
  playMilestone,
  pulseOnce,
  reducedMotion,
  rollDigit,
  useAnimated,
} from './index';

/** jsdom has neither matchMedia nor the Web Animations API: these stand in, and record. */
let osReduces = false;
let mediaListeners: (() => void)[] = [];
const animateCalls: { el: Element; keyframes: Keyframe[]; options: KeyframeAnimationOptions }[] =
  [];

beforeEach(() => {
  osReduces = false;
  mediaListeners = [];
  animateCalls.length = 0;
  window.matchMedia = ((query: string) => ({
    matches: query.includes('reduce') && osReduces,
    addEventListener: (_: string, listener: () => void) => mediaListeners.push(listener),
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
  Element.prototype.animate = function (keyframes, options) {
    animateCalls.push({
      el: this,
      keyframes: keyframes as Keyframe[],
      options: options as KeyframeAnimationOptions,
    });
    return { finished: Promise.resolve() } as unknown as Animation;
  };
  delete document.documentElement.dataset.motion;
  window.localStorage.clear();
});

afterEach(() => {
  // No Vitest globals, so Testing Library does not unmount by itself.
  cleanup();
  vi.useRealTimers();
  document.body.innerHTML = '';
});

/** Every transform the recorded animations would show. */
const transforms = () =>
  animateCalls.flatMap((call) =>
    call.keyframes
      .map((frame) => frame.transform)
      .filter((t): t is string => typeof t === 'string'),
  );

describe('the reduced-motion switch (design 6.4)', () => {
  it('reads the setting: reduce and full win, system follows the OS', () => {
    expect(reducedMotion()).toBe(false);
    osReduces = true;
    expect(reducedMotion()).toBe(true);
    document.documentElement.dataset.motion = 'full';
    expect(reducedMotion()).toBe(false);
    osReduces = false;
    document.documentElement.dataset.motion = 'reduce';
    expect(reducedMotion()).toBe(true);
    document.documentElement.dataset.motion = 'system';
    expect(reducedMotion()).toBe(false);
  });

  it('tells listeners when the setting or the OS changes', async () => {
    const listener = vi.fn();
    const stop = onReducedMotionChange(listener);
    document.documentElement.dataset.motion = 'reduce';
    await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(1);
    mediaListeners.forEach((l) => l());
    expect(listener).toHaveBeenCalledTimes(2);
    stop();
    document.documentElement.dataset.motion = 'full';
    await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('keeps the setting in a cookie, System by default', () => {
    expect(motionFromCookie('reduce')).toBe('reduce');
    expect(motionFromCookie('full')).toBe('full');
    for (const junk of [undefined, '', 'REDUCE', 'off'])
      expect(motionFromCookie(junk)).toBe('system');
    expect(motionCookie('reduce', true)).toBe(
      'sp_motion=reduce; Path=/; Max-Age=31536000; SameSite=Lax; Secure',
    );
  });
});

describe('the sequenced moments (design 6.2)', () => {
  const el = () => document.body.appendChild(document.createElement('div'));

  it('plays the milestone with token travel and scale, and only a fade when reduced', () => {
    const card = el();
    const tile = el();
    playMilestone(card, tile);
    expect(animateCalls[0]?.keyframes[0]).toEqual({
      opacity: 0,
      transform: `translateY(-${move[3]}px) scale(${scale.milestone})`,
    });
    expect(animateCalls[0]?.options).toMatchObject({
      duration: 400,
      easing: 'cubic-bezier(0.34, 1.56, 0.64, 1)',
    });
    // The shine and the eight burst pixels.
    expect(animateCalls).toHaveLength(1 + 1 + 8);
    expect(tile.querySelectorAll('.sp-burst-pixel')).toHaveLength(8);

    animateCalls.length = 0;
    document.documentElement.dataset.motion = 'reduce';
    playMilestone(el(), el());
    expect(animateCalls).toHaveLength(1);
    expect(animateCalls[0]?.keyframes).toEqual([{ opacity: 0 }, { opacity: 1 }]);
    expect(transforms()).toEqual([]);
  });

  it('grows the payout bar from the last-seen width, or shows the final width when reduced', () => {
    const segment = el();
    growSegment(segment, 0.25, 0.75);
    expect(segment.style.transform).toBe('scaleX(0.75)');
    expect(animateCalls[0]?.keyframes).toEqual([
      { transform: 'scaleX(0.25)' },
      { transform: 'scaleX(0.75)' },
    ]);
    expect(animateCalls[0]?.options).toMatchObject({ duration: 800, delay: 200 });
    pulseOnce(el());
    expect(animateCalls[1]?.keyframes.map((f) => f.opacity)).toEqual([1, 0.4, 1]);

    animateCalls.length = 0;
    osReduces = true;
    const reduced = el();
    growSegment(reduced, 0.25, 0.75);
    pulseOnce(el());
    expect(reduced.style.transform).toBe('scaleX(0.75)');
    expect(animateCalls).toEqual([]);
  });

  it('follows Calm alerts on the overlay, whatever the OS says', () => {
    osReduces = true;
    overlayAlertEnter(el(), el(), { calm: false });
    // As a part of the overlay's root, which grows with the source.
    expect(transforms()).toContain(`translateY(${move[4] / 16}rem)`);
    expect(transforms()).toContain('scaleY(0)');
    animateCalls.length = 0;
    overlayAlertEnter(el(), el(), { calm: true });
    overlayAlertExit(el(), { calm: true });
    expect(rollDigit(el(), el(), { calm: true })).toEqual([]);
    expect(transforms().filter((t) => t !== 'none')).toEqual([]);
  });

  it('evaluates the token easings as CSS does', () => {
    const out = cubicBezier(...easing.out);
    expect(out(0)).toBe(0);
    expect(out(1)).toBe(1);
    // ease-out is fast at the start: well past half way at a quarter of the time.
    expect(out(0.25)).toBeGreaterThan(0.6);
    const linear = cubicBezier(0, 0, 1, 1);
    expect(linear(0.3)).toBeCloseTo(0.3, 5);
  });
});

describe('the earnings count-up (design 6.2)', () => {
  let now = 0;
  const frames: FrameRequestCallback[] = [];
  beforeEach(() => {
    now = 0;
    frames.length = 0;
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal('cancelAnimationFrame', () => {
      frames.length = 0;
    });
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  });
  afterEach(() => vi.unstubAllGlobals());

  const advance = (ms: number) =>
    act(() => {
      now += ms;
      const due = frames.splice(0);
      due.forEach((cb) => cb(now));
    });
  const shown = () => document.querySelector('[data-count-up="value"]')?.textContent;

  it('counts up from the last-seen value, with a delta chip, and stores the new value', () => {
    window.localStorage.setItem('earned:maya:pending', '500');
    render(<CountUp cents={1262n} storageKey="earned:maya:pending" />);
    expect(window.localStorage.getItem('earned:maya:pending')).toBe('1262');
    expect(shown()).toBe('$5.00');
    expect(document.querySelector('[data-count-up="delta"]')?.textContent).toBe(' +$7.62');
    advance(0);
    advance(150);
    expect(shown()).toBe('$5.00'); // still within the 200ms start delay
    advance(450);
    const middle = shown() ?? '';
    expect(middle).not.toBe('$5.00');
    expect(middle).not.toBe('$12.62');
    advance(800);
    expect(shown()).toBe('$12.62');
  });

  it('keeps its last-seen value when the effect runs twice (React development checks)', () => {
    window.localStorage.setItem('strict', '500');
    render(
      <StrictMode>
        <CountUp cents={1262n} storageKey="strict" />
      </StrictMode>,
    );
    expect(shown()).toBe('$5.00');
    expect(document.querySelector('[data-count-up="delta"]')?.textContent).toBe(' +$7.62');
  });

  it('gives assistive tech only the final value', () => {
    window.localStorage.setItem('k', '500');
    render(<CountUp cents={1262n} storageKey="k" />);
    expect(screen.getByText('$12.62')).toHaveProperty('className', 'sp-visually-hidden');
    expect(document.querySelector('[data-count-up="value"]')?.getAttribute('aria-hidden')).toBe(
      'true',
    );
    expect(document.querySelector('[data-count-up="delta"]')?.getAttribute('aria-hidden')).toBe(
      'true',
    );
  });

  it('never counts down, and shows nothing to count without a stored value', () => {
    window.localStorage.setItem('down', '2000');
    render(<CountUp cents={1262n} storageKey="down" />);
    expect(shown()).toBe('$12.62');
    expect(document.querySelector('[data-count-up="delta"]')).toBeNull();
    expect(frames).toHaveLength(0);
    document.body.innerHTML = '';
    render(<CountUp cents={1262n} storageKey="fresh" />);
    expect(shown()).toBe('$12.62');
    expect(window.localStorage.getItem('fresh')).toBe('1262');
  });

  it('shows the final value at once when reduced, or in a background tab, chip included', () => {
    window.localStorage.setItem('r', '500');
    document.documentElement.dataset.motion = 'reduce';
    render(<CountUp cents={1262n} storageKey="r" />);
    expect(shown()).toBe('$12.62');
    expect(document.querySelector('[data-count-up="delta"]')?.textContent).toBe(' +$7.62');
    expect(frames).toHaveLength(0);

    document.body.innerHTML = '';
    delete document.documentElement.dataset.motion;
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    window.localStorage.setItem('h', '500');
    render(<CountUp cents={1262n} storageKey="h" />);
    expect(shown()).toBe('$12.62');
  });

  it('finishes at once when the tab goes to the background mid-count', () => {
    window.localStorage.setItem('bg', '500');
    render(<CountUp cents={1262n} storageKey="bg" />);
    advance(0);
    advance(400);
    act(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(shown()).toBe('$12.62');
  });
});

describe('the console turns component motion off (design 6.3)', () => {
  function Probe() {
    return <span data-testid="probe">{useAnimated() ? 'animated' : 'still'}</span>;
  }

  it('tells components, and marks the subtree for CSS', () => {
    render(<Probe />);
    expect(screen.getByTestId('probe').textContent).toBe('animated');
    document.body.innerHTML = '';
    const { container } = render(
      <Animated animated={false}>
        <Probe />
      </Animated>,
    );
    expect(screen.getByTestId('probe').textContent).toBe('still');
    expect(container.querySelector('[data-animated="false"]')?.className).toBe('sp-contents');
  });
});
