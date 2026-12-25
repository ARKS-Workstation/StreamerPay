'use client';

import { X, type LucideIcon } from 'lucide-react';
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react';

import { hold } from '../../tokens';
import { playMilestone } from '../motion/animate';
import { Icon } from './icon';
import { IconButton } from './icon-button';
import styles from './milestone-card.module.css';

/** The tile of something unlocked: its icon, with the brand pixel in the corner (design 3.1). */
export function UnlockTile({
  icon,
  size = 'md',
  ref,
}: {
  icon: LucideIcon;
  size?: 'sm' | 'md';
  ref?: React.Ref<HTMLSpanElement>;
}) {
  return (
    <span ref={ref} className={`${styles.tile} ${styles[size]}`} aria-hidden="true">
      <Icon icon={icon} size={size === 'md' ? 24 : 16} />
      <span className={styles.pixel} />
    </span>
  );
}

/** Whether the card lies over what the keyboard has gone to. A whole part of a page shows round it. */
function liesOver(card: Element | null, target: EventTarget | null): boolean {
  if (!card || !(target instanceof Element) || card.contains(target)) return false;
  const [mine, its] = [card.getBoundingClientRect(), target.getBoundingClientRect()];
  if (its.height > window.innerHeight / 2) return false;
  const beside = its.right <= mine.left || its.left >= mine.right;
  return !beside && its.bottom > mine.top && its.top < mine.bottom;
}

/**
 * A milestone card (design 6.2, 7.2): 360px, the icon's tile, "UNLOCKED", what it is, a line about
 * it, and perhaps one thing to do. It comes in from the top right with a shine and a burst of
 * pixels, or fades in under reduced motion, and leaves by itself; not while somebody points at it,
 * has the keyboard in it, or is on another tab. It makes way at once when the keyboard goes to
 * something under it (WCAG 2.4.11). Everything in it is in the Unlocks list as well.
 */
export function MilestoneCard({
  icon,
  title,
  children,
  action,
  onClose,
  stays = false,
}: {
  icon: LucideIcon;
  title: string;
  /** The line under the title. */
  children: ReactNode;
  action?: ReactNode;
  onClose: () => void;
  /** Gallery only: neither moves nor leaves. */
  stays?: boolean;
}) {
  const card = useRef<HTMLDivElement>(null);
  const tile = useRef<HTMLSpanElement>(null);
  const [pointedAt, setPointedAt] = useState(false);
  const [focused, setFocused] = useState(false);
  const waits = stays || pointedAt || focused;
  const leave = useEffectEvent(onClose);

  useEffect(() => {
    if (!stays && card.current) playMilestone(card.current, tile.current ?? undefined);
  }, [stays]);
  useEffect(() => {
    if (waits) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = () => {
      clearTimeout(timer);
      if (document.visibilityState === 'visible') timer = setTimeout(() => leave(), hold.milestone);
    };
    document.addEventListener('visibilitychange', wait);
    wait();
    return () => {
      document.removeEventListener('visibilitychange', wait);
      clearTimeout(timer);
    };
  }, [waits]);
  useEffect(() => {
    const makeWay = ({ target }: FocusEvent) => {
      if (liesOver(card.current, target)) leave();
    };
    document.addEventListener('focusin', makeWay);
    return () => document.removeEventListener('focusin', makeWay);
  }, []);

  return (
    <div
      ref={card}
      className={styles.card}
      data-milestone-card=""
      onPointerEnter={() => setPointedAt(true)}
      onPointerLeave={() => setPointedAt(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
    >
      <UnlockTile ref={tile} icon={icon} />
      <div className={styles.text}>
        <p className={`t-eyebrow ${styles.eyebrow}`}>Unlocked</p>
        <p className={`t-h4 ${styles.title}`}>{title}</p>
        <p className={`t-body-sm ${styles.line}`}>{children}</p>
        {action ? <p className={`t-body-sm ${styles.action}`}>{action}</p> : null}
      </div>
      <IconButton icon={X} label="Close" size="sm" className={styles.close} onClick={onClose} />
    </div>
  );
}
