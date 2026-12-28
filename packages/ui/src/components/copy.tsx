'use client';

import { Check, Copy, Eye, EyeOff } from 'lucide-react';
import { useEffect, useId, useRef, useState, type RefObject } from 'react';

import { hold } from '../../tokens';
import { Button } from './button';
import { copyText } from './clipboard';
import styles from './copy.module.css';
import { Icon } from './icon';
import { ShortcutHint, useShortcutKey } from './shortcuts';
import { useStreamerSafe } from './streamer-safe';

/** "Copy" turns to "Copied" with a check for `--sp-hold-copied`, then back (design 6.2). */
function useCopied(): [boolean, (text: string | Promise<string | null>) => Promise<void>] {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async (text: string | Promise<string | null>) => {
    if (!(await copyText(text))) return;
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), hold.copied);
  };
  return [copied, copy];
}

/**
 * What a copy button says: its words with the copy icon, then "Copied" with a check that snaps in
 * (design 6.2). Both have one place, as wide as the wider of them, so the button keeps its width and
 * nothing beside it moves (6.3). `centred`: words so short that the room beside them would show.
 */
function CopyWords({
  copied,
  centred = false,
  children,
}: {
  copied: boolean;
  centred?: boolean;
  children: string;
}) {
  return (
    <span className={styles.swap} data-copied={copied} {...(centred ? { 'data-centred': '' } : {})}>
      <span>
        <Icon icon={Copy} />
        {children}
      </span>
      <span>
        <Icon icon={Check} {...(copied ? { className: 'sp-check-in' } : {})} />
        Copied
      </span>
    </span>
  );
}

/** How long the chip's border stays accent once a new code is in (design 6.2, "Code reveal"). */
const REVEAL_BORDER_MS = 600;

/**
 * The end of a reveal: once the last character has faded in, the border lights up. The fade itself
 * is CSS (`.sp-code-reveal`), so it plays before the page's script does; asking the character for
 * its animation tells when it ends, also when it already has. Under reduced motion there is none,
 * and nothing lights.
 */
function useReveal(on: boolean): [RefObject<HTMLSpanElement | null>, boolean] {
  const characters = useRef<HTMLSpanElement>(null);
  const [lit, setLit] = useState(false);
  useEffect(() => {
    const fades = on ? (characters.current?.lastElementChild?.getAnimations() ?? []) : [];
    if (fades.length === 0) return;
    let gone = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void Promise.allSettled(fades.map((fade) => fade.finished)).then(() => {
      if (gone) return;
      setLit(true);
      timer = setTimeout(() => setLit(false), REVEAL_BORDER_MS);
    });
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [on]);
  return [characters, lit];
}

/** A code longer than this steps down a size on a phone, to stay on one line. */
const LONG_CODE = 12;

/**
 * The streamer's code (design 7.2): one button, "Copy code MAYA", in `mono-xl` on the dashboard
 * or `mono-lg` on cards, with the copy icon on the right. A copy turns the icon to a check and the
 * border to the accent, then reverts. The visible text is the code alone, so the button's name
 * contains its visible label (WCAG 2.5.3). Its `shortcut` shows as a keycap next to the chip on
 * large screens (design 8.2). `reveal` shows a new code arriving, on the sign-up screen (6.2).
 */
export function CodeChip({
  code,
  size = 'mono-xl',
  shortcut,
  reveal = false,
}: {
  code: string;
  size?: 'mono-xl' | 'mono-lg';
  shortcut?: string;
  reveal?: boolean;
}) {
  const [copied, copy] = useCopied();
  const [characters, lit] = useReveal(reveal);
  const key = useShortcutKey(shortcut);
  const upper = code.toUpperCase();
  return (
    <span className={styles.chipWrap}>
      <button
        type="button"
        className={`${styles.chip} sp-press ${copied || lit ? 'sp-copied' : ''}`}
        aria-label={copied ? `Copied code ${upper}` : `Copy code ${upper}`}
        aria-keyshortcuts={key}
        onClick={() => void copy(upper)}
        data-code-chip={upper}
        data-long={upper.length > LONG_CODE ? '' : undefined}
      >
        {reveal ? (
          <span ref={characters} className={`t-${size} ${styles.code} sp-code-reveal`}>
            {[...upper].map((character, at) => (
              // A code never changes under the reader, so a character's place names it.
              <span key={at}>{character}</span>
            ))}
          </span>
        ) : (
          <span className={`t-${size} ${styles.code}`}>{upper}</span>
        )}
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
      {shortcut ? <ShortcutHint keys={[shortcut]} /> : null}
    </span>
  );
}

/**
 * A button that copies `value`, named by what it copies: "Copy your link" turns to "Copied"
 * (design 6.2), at the same width.
 */
export function CopyButton({
  value,
  children,
  variant = 'secondary',
  describedBy,
}: {
  value: string;
  children: string;
  variant?: 'primary' | 'secondary';
  /** The ID of what tells this button from others that say the same, such as a row's title. */
  describedBy?: string;
}) {
  const [copied, copy] = useCopied();
  return (
    <>
      <Button variant={variant} onClick={() => void copy(value)} aria-describedby={describedBy}>
        <CopyWords copied={copied}>{children}</CopyWords>
      </Button>
      <span className="sp-visually-hidden" role="status">
        {copied ? 'Copied' : ''}
      </span>
    </>
  );
}

/** The Copy button beside a value on show, named by what it copies. `shortcut` presses it (8.2). */
function CopyAction({
  label,
  value,
  shortcut,
}: {
  label: string;
  value: string;
  shortcut?: string;
}) {
  const key = useShortcutKey(shortcut);
  const [copied, copy] = useCopied();
  return (
    <>
      <Button
        variant="secondary"
        onClick={() => void copy(value)}
        aria-label={`${copied ? 'Copied' : 'Copy'} ${label}`}
        aria-keyshortcuts={key}
      >
        <CopyWords copied={copied} centred>
          Copy
        </CopyWords>
      </Button>
      <span className="sp-visually-hidden" role="status">
        {copied ? `Copied ${label}` : ''}
      </span>
    </>
  );
}

/**
 * Text to paste somewhere else, in `mono`: a title, a description, a comment (plan 9.9). All of it
 * shows, line by line as it will be pasted, with its Copy button beside it, or under it on a phone.
 */
export function CopyBlock({
  label,
  value,
}: {
  /** What the text is, for assistive tech ("Title for Horror game"). */
  label: string;
  value: string;
}) {
  return (
    <div className={styles.block} data-copy-block="">
      <p className={`t-mono ${styles.lines}`} role="group" aria-label={label}>
        {value}
      </p>
      <CopyAction label={label} value={value} />
    </div>
  );
}

/**
 * Where to cut a value so its start (the domain) and its end (the code) stay visible: at the last
 * `?`, `#` or `/`, with room for `?code=` and the longest code there is.
 */
export function splitForTruncation(value: string): [string, string] {
  const cut = Math.max(...['/', '#', '?'].map((mark) => value.lastIndexOf(mark)));
  const keep = cut >= 0 ? value.length - cut : 0;
  const end = Math.min(Math.max(keep, 8), 26, value.length);
  return [value.slice(0, value.length - end), value.slice(value.length - end)];
}

/** A link as it is read: `https://` says nothing to a person, and takes room the code needs. */
const withoutScheme = (value: string): string => value.replace(/^https?:\/\//, '');

/** The value in its box: one line, cut in the middle, and `spoken` for assistive tech. */
function FieldValue({ label, shown, spoken }: { label: string; shown: string; spoken: string }) {
  const [start, end] = splitForTruncation(withoutScheme(shown));
  return (
    <span className={`t-mono ${styles.text}`} role="group" aria-label={label}>
      <span className={styles.value} aria-hidden="true">
        <span className={styles.start}>{start}</span>
        <span className={styles.end}>
          <bdi>{end}</bdi>
        </span>
      </span>
      <span className="sp-visually-hidden">{spoken}</span>
    </span>
  );
}

/**
 * "Reveal", then "Hide". In streamer-safe mode it does nothing (design 8.1), and says why on a line
 * of its own under the whole field, whose row stays in line.
 */
function Reveal({ masked, onPress }: { masked: boolean; onPress: () => void }) {
  const safe = useStreamerSafe();
  const why = useId();
  return (
    <>
      <Button
        variant="secondary"
        icon={masked ? Eye : EyeOff}
        onClick={() => (safe.on ? undefined : onPress())}
        {...(safe.on ? { 'aria-disabled': true, 'aria-describedby': why } : {})}
      >
        {masked ? 'Reveal' : 'Hide'}
      </Button>
      {safe.on ? (
        <span id={why} className={`t-body-sm ${styles.why}`}>
          Hidden while streamer-safe is on.
        </span>
      ) : null}
    </>
  );
}

/**
 * A read-only value with a Copy button (design 7.2), in `mono`, cut in the middle so the domain
 * and the code stay visible; what is copied is the whole of it. A secret (the overlay URL) is
 * masked after its `#` until Reveal; streamer-safe mode keeps it masked and disables Reveal, while
 * Copy still works: the clipboard is not on stream. While masked the secret is not in the DOM.
 * `shortcut` is the key that presses Copy (design 8.2); the row it stands in shows the keycap.
 */
export function CopyField({
  label,
  value,
  secret = false,
  shortcut,
}: {
  /** What the value is, for assistive tech ("Overlay URL"). */
  label: string;
  value: string;
  secret?: boolean;
  shortcut?: string;
}) {
  const safe = useStreamerSafe();
  const [revealed, setRevealed] = useState(false);
  const masked = secret && (!revealed || safe.on);
  const shown = masked ? maskSecret(value) : value;
  return (
    <div
      className={secret ? `${styles.field} ${styles.secret}` : styles.field}
      data-copy-field={masked ? 'masked' : 'shown'}
    >
      <FieldValue label={label} shown={shown} spoken={masked ? `${label}, hidden` : shown} />
      {secret ? <Reveal masked={masked} onPress={() => setRevealed((r) => !r)} /> : null}
      <CopyAction label={label} value={value} {...(shortcut ? { shortcut } : {})} />
    </div>
  );
}

/**
 * A secret that the page does not have (design 7.2, 8.1): the server gives it when it is asked for,
 * so it is neither in the page's source nor in its DOM. "Copy" copies it without showing it. "Reveal"
 * shows it until "Hide", which forgets it again; in streamer-safe mode nothing is shown, and turning
 * the mode on hides what was. Otherwise it looks and works as the masked `CopyField`.
 */
export function SecretField({
  label,
  start,
  read,
}: {
  /** What the secret is, for assistive tech ("Overlay URL"). */
  label: string;
  /** What everybody may see of it: `streamerpay.example/o#`. */
  start: string;
  /** Asks for the whole of it. Null when there is none; whoever asks says why. */
  read: () => Promise<string | null>;
}) {
  const safe = useStreamerSafe();
  const [revealed, setRevealed] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [copied, copy] = useCopied();
  if (safe.on && revealed !== null) setRevealed(null);
  const masked = revealed === null;
  const ask = async (take: (secret: Promise<string | null>) => Promise<void>) => {
    if (asking) return;
    setAsking(true);
    await take(read());
    setAsking(false);
  };
  return (
    <div
      className={`${styles.field} ${styles.secret}`}
      data-copy-field={masked ? 'masked' : 'shown'}
    >
      <FieldValue
        label={label}
        shown={revealed ?? maskSecret(start)}
        spoken={revealed ?? `${label}, hidden`}
      />
      <Reveal
        masked={masked}
        onPress={() =>
          masked ? void ask(async (secret) => setRevealed(await secret)) : setRevealed(null)
        }
      />
      <Button
        variant="secondary"
        onClick={() => void ask(copy)}
        aria-label={`${copied ? 'Copied' : 'Copy'} ${label}`}
      >
        <CopyWords copied={copied} centred>
          Copy
        </CopyWords>
      </Button>
      <span className="sp-visually-hidden" role="status">
        {copied ? `Copied ${label}` : ''}
      </span>
    </div>
  );
}

/**
 * The value with everything after its `#` replaced by dots. A value without one is a secret as a
 * whole, and keeps only the prefix that says what it is, such as the `sprt_` of a release token.
 */
export function maskSecret(value: string): string {
  const hash = value.indexOf('#');
  const keep = hash >= 0 ? hash + 1 : (/^[a-z]{2,8}_/.exec(value)?.[0].length ?? 0);
  return `${value.slice(0, keep)}••••••••`;
}
