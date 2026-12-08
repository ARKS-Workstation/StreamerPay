'use client';

import {
  Avatar,
  Banner,
  Button,
  EmptyState,
  Keycap,
  LiveIndicator,
  Skeleton,
} from '@sp/ui/components';
import { Gamepad2 } from 'lucide-react';

import styles from './design.module.css';

/** Banners, skeletons, the empty state, keycaps, avatars and LIVE (design 7.2), per theme. */
export function DisplayGallery({ theme }: { theme: string }) {
  return (
    <div className={styles.displayGallery} data-display-gallery={theme}>
      <div className={styles.banners}>
        <Banner
          level="info"
          message="New: tagged links for each video."
          link={{ href: '#help', label: 'How they work' }}
        />
        <Banner level="warning" message="Payouts are a day late this month." />
        <Banner level="danger" message="Checkout is paused while we fix a problem." />
      </div>

      <div className={styles.skeletons} aria-busy="true">
        <span className="sp-visually-hidden">Loading sales</span>
        <Skeleton shape="media" className={styles.skeletonMedia} />
        <div className={styles.skeletonLines}>
          <Skeleton className={styles.skeletonWide} />
          <Skeleton className={styles.skeletonHalf} />
          <Skeleton className={styles.skeletonThird} />
        </div>
      </div>

      <EmptyState icon={Gamepad2} title="No games yet." action={<Button>Browse games</Button>}>
        That&apos;s fixable.
      </EmptyState>

      <p className="t-body">
        Copy your code with <Keycap>c</Keycap>, a game link with <Keycap>1</Keycap> to{' '}
        <Keycap>3</Keycap>, and open the palette with <Keycap>Ctrl</Keycap> <Keycap>K</Keycap>.
      </p>

      <div className={styles.row}>
        <Avatar name="Maya" size={32} />
        <Avatar name="Åsa" size={48} />
        <Avatar name="Leo" size={96} label="Leo's avatar" />
        <Avatar name="Noor" size={48} src="/dev/no-such-avatar.png" />
        <LiveIndicator />
      </div>
    </div>
  );
}
