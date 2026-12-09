'use client';

import { useEffect, useState, type MouseEvent } from 'react';

import { GoogleGlyph, TwitchGlyph } from './brand/glyphs';
import styles from './brand/sign-in.module.css';
import { Loader } from './loader';

/**
 * "Sign in with Twitch" and "Sign in with Google" (design 7.2): 48px, full width on mobile, each
 * in its brand's colours with its official mark. A link to our OAuth start route, or, given
 * `submit`, a button that posts its form (the `/join` page, where only a click may count: a link
 * scanner follows links, it does not press buttons). After a click it shows the loader while the
 * browser goes to the provider. For Google, a caption sits above the button ("For YouTube
 * creators"), never inside it.
 */
export type SignInProvider = 'twitch' | 'google';

/** How long a pressed button stays busy if its page never leaves. */
export const SIGN_IN_BUSY_MS = 10_000;

const LABEL: Record<SignInProvider, string> = {
  twitch: 'Sign in with Twitch',
  google: 'Sign in with Google',
};

export function SignInButton({
  provider,
  href,
  submit,
  caption,
  loading: forcedLoading = false,
  className,
}: {
  provider: SignInProvider;
  caption?: string;
  /** Gallery only: show the loading state. */
  loading?: boolean;
  className?: string;
} & (
  | { href: string; submit?: never }
  | {
      href?: never;
      /** A submit button for its form, sending `name=value`. */
      submit: { name: string; value: string };
    }
)) {
  const [clicked, setClicked] = useState(false);
  const loading = forcedLoading || clicked;
  // Back from the provider, the browser may restore this page as it was: ready again.
  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => {
      if (event.persisted) setClicked(false);
    };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, []);
  // A press whose page never leaves (the person stopped it, or it was refused) is ready again
  // after a while, rather than busy until a reload.
  useEffect(() => {
    if (!clicked) return undefined;
    let leaving = false;
    const onHide = () => {
      leaving = true;
    };
    window.addEventListener('pagehide', onHide);
    const timer = window.setTimeout(() => {
      if (!leaving) setClicked(false);
    }, SIGN_IN_BUSY_MS);
    return () => {
      window.removeEventListener('pagehide', onHide);
      window.clearTimeout(timer);
    };
  }, [clicked]);
  const onClick = (event: MouseEvent<HTMLElement>) => {
    // A second click while the provider loads would start a second sign-in.
    if (loading) event.preventDefault();
    else setClicked(true);
  };
  const classes = [
    styles.button,
    styles[provider],
    loading ? styles.loading : '',
    't-label',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');
  const content = (
    <>
      <span className={styles.content}>
        {provider === 'twitch' ? <TwitchGlyph /> : <GoogleGlyph />}
        {LABEL[provider]}
      </span>
      {loading ? <Loader className={styles.loader} /> : null}
    </>
  );
  const button = submit ? (
    <button
      type="submit"
      name={submit.name}
      value={submit.value}
      onClick={onClick}
      aria-busy={loading || undefined}
      className={classes}
      data-provider={provider}
    >
      {content}
    </button>
  ) : (
    <a
      href={href}
      onClick={onClick}
      aria-busy={loading || undefined}
      className={classes}
      data-provider={provider}
    >
      {content}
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
