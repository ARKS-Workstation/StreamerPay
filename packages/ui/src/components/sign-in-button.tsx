'use client';

import { useState, type MouseEvent } from 'react';

import { GoogleGlyph, TwitchGlyph } from './brand/glyphs';
import styles from './brand/sign-in.module.css';
import { Loader } from './loader';

/**
 * "Sign in with Twitch" and "Sign in with Google" (design 7.2): 48px, full width on mobile, each
 * in its brand's colours with its official mark. They are links to our OAuth start route; after a
 * click the button shows the loader while the browser goes to the provider. For Google, a caption
 * sits above the button ("For YouTube creators"), never inside it.
 */
export type SignInProvider = 'twitch' | 'google';

const LABEL: Record<SignInProvider, string> = {
  twitch: 'Sign in with Twitch',
  google: 'Sign in with Google',
};

export function SignInButton({
  provider,
  href,
  caption,
  loading: forcedLoading = false,
  className,
}: {
  provider: SignInProvider;
  href: string;
  caption?: string;
  /** Gallery only: show the loading state. */
  loading?: boolean;
  className?: string;
}) {
  const [clicked, setClicked] = useState(false);
  const loading = forcedLoading || clicked;
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    // A second click while the provider loads would start a second sign-in.
    if (loading) event.preventDefault();
    else setClicked(true);
  };
  const button = (
    <a
      href={href}
      onClick={onClick}
      aria-busy={loading || undefined}
      className={[
        styles.button,
        styles[provider],
        loading ? styles.loading : '',
        't-label',
        className ?? '',
      ]
        .filter(Boolean)
        .join(' ')}
      data-provider={provider}
    >
      <span className={styles.content}>
        {provider === 'twitch' ? <TwitchGlyph /> : <GoogleGlyph />}
        {LABEL[provider]}
      </span>
      {loading ? <Loader className={styles.loader} /> : null}
    </a>
  );
  if (!caption) return button;
  return (
    <div className={styles.stack}>
      <span className={`t-label ${styles.caption}`}>{caption}</span>
      {button}
    </div>
  );
}
