'use client';

import { CircleAlert, Info, TriangleAlert, X, type LucideIcon } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';

import styles from './display.module.css';
import { Icon } from './icon';
import { IconButton } from './icon-button';

/**
 * Status and display pieces (design 7.1, 7.2 Foundations): the site status banner, skeletons,
 * the empty state, keycaps, avatars and the LIVE indicator.
 */

export type BannerLevel = 'info' | 'warning' | 'danger';

const BANNER_ICON: Record<BannerLevel, LucideIcon> = {
  info: Info,
  warning: TriangleAlert,
  danger: CircleAlert,
};

/**
 * The site status banner (design 7.2, plan 3.8): full width under the header, an icon, one
 * sentence and an optional link. A danger banner is critical and cannot be dismissed, and is
 * announced at once; the others can be closed for this page view.
 */
export function Banner({
  level,
  message,
  link,
  dismissLabel = 'Dismiss',
  dismissible = level !== 'danger',
  inColumn = false,
}: {
  level: BannerLevel;
  message: string;
  link?: { href: string; label: string };
  dismissLabel?: string;
  /** False for one that is true of the page itself, like a draft's. */
  dismissible?: boolean;
  /** Among the page's own text, where it has the corners of a card (5.4). */
  inColumn?: boolean;
}) {
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;
  return (
    <div
      className={[styles.banner, inColumn ? styles.inColumn : ''].filter(Boolean).join(' ')}
      data-level={level}
      role={level === 'danger' ? 'alert' : 'status'}
    >
      <Icon icon={BANNER_ICON[level]} size={20} className={styles.bannerIcon} />
      <p className={`t-body ${styles.bannerText}`}>
        {message}
        {link ? <a href={link.href}>{link.label}</a> : null}
      </p>
      {dismissible ? (
        <IconButton icon={X} label={dismissLabel} size="sm" onClick={() => setDismissed(true)} />
      ) : null}
    </div>
  );
}

/**
 * A skeleton block in the content's shape: a line (radius 4, text height) or media (radius 12).
 * It shows only after 300ms, with no script (motion.css), so fast loads never flicker; screen
 * readers skip it (the loading region says `aria-busy`).
 */
export function Skeleton({
  shape = 'line',
  className,
}: {
  shape?: 'line' | 'media';
  /** The block's size, from the caller's own class: the content's shape. */
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={['sp-skeleton', styles[shape], className ?? ''].filter(Boolean).join(' ')}
      data-skeleton={shape}
    />
  );
}

/** An empty state (design 7.1, 9.3): a 24px icon, a one-line title, one sentence, one action. */
export function EmptyState({
  icon,
  title,
  children,
  action,
  titleAs: Title = 'p',
}: {
  icon: LucideIcon;
  title: string;
  children: ReactNode;
  action?: ReactNode;
  /** `h1` where the empty state is the whole page (the 404 and 500 pages, design 7.3). */
  titleAs?: 'p' | 'h1' | 'h2';
}) {
  return (
    <div className={styles.empty}>
      <Icon icon={icon} size={24} className={styles.emptyIcon} />
      <Title className={`t-h4 ${styles.emptyTitle}`}>{title}</Title>
      <p className={`t-body ${styles.emptyBody}`}>{children}</p>
      {action ? <div className={styles.emptyAction}>{action}</div> : null}
    </div>
  );
}

/** A keycap for keyboard shortcuts (design 7.2, 8.2). */
export function Keycap({ children }: { children: ReactNode }) {
  return <kbd className={styles.keycap}>{children}</kbd>;
}

/**
 * An avatar (design 5.6, 7.2): a circle at 32, 48 or 96px with a 1px ring. Without a picture, or
 * when it fails to load, the first letter of the name on surface-3. Decorative beside the name
 * unless `label` is given.
 */
export function Avatar({
  name,
  src,
  size = 32,
  label,
}: {
  name: string;
  src?: string;
  size?: 32 | 48 | 96;
  label?: string;
}) {
  const [failed, setFailed] = useState(false);
  const image = useRef<HTMLImageElement>(null);
  // A server-rendered picture can fail before React attaches onError: check once on mount.
  useEffect(() => {
    const img = image.current;
    if (img?.complete && img.naturalWidth === 0) setFailed(true);
  }, [src]);
  const letter = Array.from(name.trim())[0]?.toLocaleUpperCase() ?? '?';
  const showImage = src && !failed;
  return (
    <span
      className={`${styles.avatar} ${styles[`size${size}`]}`}
      {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}
      data-avatar={showImage ? 'image' : 'letter'}
    >
      {showImage ? (
        <img
          ref={image}
          src={src}
          alt=""
          width={size}
          height={size}
          onError={() => setFailed(true)}
        />
      ) : (
        letter
      )}
    </span>
  );
}

/** "LIVE": a static dot in the live colour and the word, never pulsing (design 7.2). */
export function LiveIndicator({ label = 'LIVE' }: { label?: string }) {
  return (
    <span className={`t-eyebrow ${styles.live}`}>
      <span className={styles.liveDot} aria-hidden="true" />
      {label}
    </span>
  );
}
