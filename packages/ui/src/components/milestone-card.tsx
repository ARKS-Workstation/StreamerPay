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

/**
 * A milestone card (design 6.2, 7.2): 360px, the icon's tile, "UNLOCKED", what it is, a line about
 * it, and perhaps one thing to do. It comes in from the top right with a shine and a burst of
 * pixels, or fades in under reduced motion, and leaves by itself; not while somebody points at it,
 * has the keyboard in it, or is on another tab. Everything in it is in the Unlocks list as well.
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
  const [busy, setBusy] = useState(false);
  const leave = useEffectEvent(onClose);

  useEffect(() => {
    if (!stays && card.current) playMilestone(card.current, tile.current ?? undefined);
  }, [stays]);
  useEffect(() => {
    if (stays || busy) return undefined;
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
  }, [stays, busy]);

  return (
    <div
      ref={card}
      className={styles.card}
      data-milestone-card=""
      onPointerEnter={() => setBusy(true)}
      onPointerLeave={(event) => setBusy(event.currentTarget.contains(document.activeElement))}
      onFocus={() => setBusy(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setBusy(false);
      }}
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
