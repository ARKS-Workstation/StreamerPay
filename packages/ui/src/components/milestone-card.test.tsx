// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { LockOpen } from 'lucide-react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { hold } from '../../tokens';
import { Button, MilestoneCard } from './index';

let played: string[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  played = [];
  // jsdom has no Web Animations.
  Element.prototype.animate = function animate(this: Element) {
    played.push(this.className);
    return { finished: new Promise(() => undefined) } as unknown as Animation;
  };
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const show = (onClose: () => void) =>
  render(
    <MilestoneCard
      icon={LockOpen}
      title="Invites unlocked."
      action={<Button>Invite a streamer</Button>}
      onClose={onClose}
    >
      Know a streamer who’d like this?
    </MilestoneCard>,
  );
const card = () => {
  const found = document.querySelector('[data-milestone-card]');
  if (!found) throw new Error('no card');
  return found;
};
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));

describe('MilestoneCard (design 6.2, 7.2)', () => {
  it('says what was unlocked, plays once, and leaves by itself after its time', () => {
    const onClose = vi.fn();
    const { rerender } = show(onClose);
    expect(card().textContent).toContain('Unlocked');
    expect(card().textContent).toContain('Invites unlocked.');
    const moments = played.length;
    // The card, the shine across its tile and eight pixels.
    expect(moments).toBe(10);
    rerender(
      <MilestoneCard icon={LockOpen} title="Invites unlocked." onClose={onClose}>
        Again
      </MilestoneCard>,
    );
    expect(played).toHaveLength(moments);
    wait(hold.milestone - 1);
    expect(onClose).not.toHaveBeenCalled();
    wait(1);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('stays while somebody points at it, has the keyboard in it, or looks at another tab', () => {
    const onClose = vi.fn();
    show(onClose);
    fireEvent.pointerEnter(card());
    wait(hold.milestone * 2);
    fireEvent.pointerLeave(card());
    wait(hold.milestone - 1);
    const button = screen.getByRole('button', { name: 'Invite a streamer' });
    act(() => button.focus());
    wait(hold.milestone * 2);
    // Moving on inside it is not leaving it, and one of the two is enough to keep it.
    act(() => screen.getByRole('button', { name: 'Close' }).focus());
    fireEvent.pointerEnter(card());
    fireEvent.pointerLeave(card());
    wait(hold.milestone * 2);
    fireEvent.pointerEnter(card());
    act(() => (document.activeElement as HTMLElement).blur());
    wait(hold.milestone * 2);
    fireEvent.pointerLeave(card());
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    fireEvent(document, new Event('visibilitychange'));
    wait(hold.milestone * 2);
    expect(onClose).not.toHaveBeenCalled();
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    fireEvent(document, new Event('visibilitychange'));
    wait(hold.milestone);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('makes way when the keyboard goes to something under it, and for nothing else', () => {
    const onClose = vi.fn();
    show(onClose);
    const at = (element: Element, [left, top, width, height]: readonly number[]) => {
      element.getBoundingClientRect = () => new DOMRect(left, top, width, height);
    };
    at(card(), [400, 80, 360, 140]);
    const focusAt = (box: readonly number[]) => {
      const button = document.body.appendChild(document.createElement('button'));
      at(button, box);
      act(() => button.focus());
    };
    // Left of it, right of it, above, below, and a part of the page that is far larger than it.
    for (const box of [
      [300, 100, 100, 40],
      [760, 100, 100, 40],
      [500, 40, 100, 40],
      [500, 220, 100, 40],
      [0, 0, 760, window.innerHeight],
    ]) {
      focusAt(box);
    }
    const inside = screen.getByRole('button', { name: 'Close' });
    at(inside, [700, 90, 40, 40]);
    act(() => inside.focus());
    expect(onClose).not.toHaveBeenCalled();
    // One of its edges is enough, also while somebody points at it.
    fireEvent.pointerEnter(card());
    focusAt([350, 210, 60, 40]);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('closes when asked', () => {
    const onClose = vi.fn();
    show(onClose);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});
