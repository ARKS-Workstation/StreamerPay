'use client';

import { Check, Copy, Eye, EyeOff } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { hold } from '../../tokens';
import { Button } from './button';
import { copyText } from './clipboard';
import styles from './copy.module.css';
import { Keycap } from './display';
import { Icon } from './icon';
import { useStreamerSafe } from './streamer-safe';

/** "Copy" turns to "Copied" with a check for `--sp-hold-copied`, then back (design 6.2). */
function useCopied(): [boolean, (text: string) => Promise<void>] {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async (text: string) => {
    if (!(await copyText(text))) return;
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), hold.copied);
  };
  return [copied, copy];
}

/**
 * The streamer's code (design 7.2): one button, "Copy code MAYA", in `mono-xl` on the dashboard
 * or `mono-lg` on cards, with the copy icon on the right. A copy turns the icon to a check and the
 * border to the accent, then reverts. The visible text is the code alone, so the button's name
 * contains its visible label (WCAG 2.5.3). The `c` shortcut shows as a keycap next to the chip on
 * large screens (design 8.2); the dashboard shortcuts (M1a.36) wire the key.
 */
export function CodeChip({
  code,
  size = 'mono-xl',
  shortcut,
}: {
  code: string;
  size?: 'mono-xl' | 'mono-lg';
  shortcut?: string;
}) {
  const [copied, copy] = useCopied();
  const upper = code.toUpperCase();
  return (
    <span className={styles.chipWrap}>
      <button
        type="button"
        className={`${styles.chip} sp-press ${copied ? 'sp-copied' : ''}`}
        aria-label={copied ? `Copied code ${upper}` : `Copy code ${upper}`}
        aria-keyshortcuts={shortcut}
        onClick={() => void copy(upper)}
        data-code-chip={upper}
      >
        <span className={`t-${size} ${styles.code}`}>{upper}</span>
        <span className={`${styles.action} ${styles.glyph}`} aria-hidden="true">
          {copied ? (
            <Icon key="check" icon={Check} size={20} className="sp-check-in" />
          ) : (
            <Icon icon={Copy} size={20} />
          )}
        </span>
        <span className="sp-visually-hidden" role="status">
          {copied ? 'Copied' : ''}
        </span>
      </button>
      {shortcut ? (
        <span className={styles.shortcut} aria-hidden="true">
          <Keycap>{shortcut}</Keycap>
        </span>
      ) : null}
    </span>
  );
}

/** Where to cut a value so its start (the domain) and its end (the code) stay visible. */
export function splitForTruncation(value: string): [string, string] {
  const cut = Math.max(value.lastIndexOf('/'), value.lastIndexOf('#'));
  const keep = cut >= 0 ? value.length - cut : 0;
  const end = Math.min(Math.max(keep, 8), 24, value.length);
  return [value.slice(0, value.length - end), value.slice(value.length - end)];
}

/**
 * A read-only value with a Copy button (design 7.2), in `mono`, cut in the middle so the domain
 * and the code stay visible. A secret (the overlay URL) is masked after its `#` until Reveal;
 * streamer-safe mode keeps it masked and disables Reveal, while Copy still works: the clipboard
 * is not on stream. While masked the secret is not in the DOM.
 */
export function CopyField({
  label,
  value,
  secret = false,
  copyLabel = 'Copy',
}: {
  /** What the value is, for assistive tech ("Overlay URL"). */
  label: string;
  value: string;
  secret?: boolean;
  copyLabel?: string;
}) {
  const safe = useStreamerSafe();
  const [revealed, setRevealed] = useState(false);
  const [copied, copy] = useCopied();
  const masked = secret && (!revealed || safe.on);
  const shown = masked ? maskSecret(value) : value;
  const [start, end] = splitForTruncation(shown);
  return (
    <div className={styles.field} data-copy-field={masked ? 'masked' : 'shown'}>
      <span className={`t-mono ${styles.text}`} role="group" aria-label={label}>
        <span className={styles.start} aria-hidden="true">
          {start}
        </span>
        <span className={styles.end} aria-hidden="true">
          {end}
        </span>
        <span className="sp-visually-hidden">{masked ? `${label}, hidden` : shown}</span>
      </span>
      {secret ? (
        <Button
          variant="secondary"
          icon={masked ? Eye : EyeOff}
          onClick={() => setRevealed((r) => !r)}
          {...(safe.on ? { disabledReason: 'Hidden while streamer-safe is on.' } : {})}
        >
          {masked ? 'Reveal' : 'Hide'}
        </Button>
      ) : null}
      <Button
        variant="secondary"
        icon={copied ? Check : Copy}
        onClick={() => void copy(value)}
        aria-label={`${copied ? 'Copied' : copyLabel} ${label}`}
      >
        {copied ? 'Copied' : copyLabel}
      </Button>
      <span className="sp-visually-hidden" role="status">
        {copied ? `Copied ${label}` : ''}
      </span>
    </div>
  );
}

/** The value with everything after its `#` (or its last 8 characters) replaced by dots. */
export function maskSecret(value: string): string {
  const hash = value.indexOf('#');
  const keep = hash >= 0 ? hash + 1 : Math.max(0, value.length - 8);
  return `${value.slice(0, keep)}••••••••`;
}
