'use client';

import type { SeenLive } from '@sp/db';
import {
  Button,
  LiveIndicator,
  ShortcutHint,
  useShortcutKey,
  useStreamerSafe,
  useToast,
} from '@sp/ui/components';
import { hold } from '@sp/ui/tokens';
import { Eye, EyeOff } from 'lucide-react';
import { useRouter } from 'next/navigation';
import {
  createContext,
  startTransition,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import { isShortcut } from '../chrome/shortcut-keys';
import { saveSetting } from './save-setting';
import styles from './streamer-safe.module.css';

/** How long the button or `s` is held to turn the mode off while live; the bar fills as long. */
const HOLD_MS = 1000;

/** Other tabs of the dashboard: turning the mode on here turns it on there. */
const CHANNEL = 'sp:streamer-safe';

/**
 * Next.js leaves everything a page passed to the browser in inline scripts, amounts included.
 * They have done their work by now; without them, none of it is left in the page (design 8.1).
 */
function dropSentValues(): void {
  for (const script of document.querySelectorAll('script:not([src])')) {
    if (script.textContent.includes('__next_f')) script.remove();
  }
}

/** What a page says of it: a notice about a video of theirs is not proof that they stream. */
export const liveWords = (live: SeenLive): string =>
  live === 'maybe' ? 'You may be live' : 'You’re live';

interface SafeControl {
  on: boolean;
  /** Whether we see them live, as far as this page knows. */
  live: SeenLive;
  /** A hold is under way: the bar fills. */
  holding: boolean;
  turnOn: () => void;
  /**
   * `sure`: held for a second, or said so in a dialog. Without it, it stays on while live, and
   * `whenLive` takes over when only the server knew that they are; it explains the hold if not.
   */
  turnOff: (sure: boolean, whenLive?: () => void) => void;
  startHold: () => void;
  /** Lets go. True when that ended a hold too early. */
  endHold: () => boolean;
  /** Says how it is turned off while live. */
  explain: () => void;
}

const SafeControlContext = createContext<SafeControl | null>(null);

export function useSafeControl(): SafeControl {
  const control = useContext(SafeControlContext);
  if (!control) throw new Error('useSafeControl needs a StreamerSafeControl');
  return control;
}

/**
 * Streamer-safe mode on the dashboard (design 8.1). On is instant and saved behind it. Off is
 * saved first, because the server keeps the amounts back until it is. While live it takes a hold
 * of a second, of the button or of `s`, so a stray key press on stream shows nothing. The server
 * has the last word on whether they are live: this page may be older than the stream. It also
 * turns the mode on when they go live (0044), which an open page hears when it next refreshes.
 */
export function StreamerSafeControl({
  live: seenLive,
  shortcut,
  children,
}: {
  live: SeenLive;
  /** Whether `s` works: the creator can turn single-key shortcuts off (8.2). */
  shortcut: boolean;
  children: ReactNode;
}) {
  const { on, setOn } = useStreamerSafe();
  const toast = useToast();
  const router = useRouter();
  const [live, setLive] = useState(seenLive);
  const [known, setKnown] = useState(seenLive);
  if (known !== seenLive) {
    setKnown(seenLive);
    setLive(seenLive);
  }
  const [holding, setHolding] = useState(false);
  const [said, setSaid] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const explained = useRef(-Infinity);
  const liveNow = useRef(live);
  /** What they asked for last, and the save under way: the last press is the one that stays. */
  const wanted = useRef(on);
  const saving = useRef<Promise<unknown>>(Promise.resolve());
  const otherTabs = useRef<BroadcastChannel>(undefined);

  const control = useMemo<SafeControl>(() => {
    const save = (next: boolean, sure = false) => {
      const saved = saving.current.then(() =>
        saveSetting({ setting: 'streamerSafe', on: next, sure }),
      );
      saving.current = saved;
      return saved;
    };
    const explain = () => {
      // Pressed again and again, it says so once.
      if (performance.now() - explained.current < hold.toast) return;
      explained.current = performance.now();
      toast({
        title: `${liveWords(liveNow.current)}. Hold for 1 second to turn it off.`,
        body: 'You can also turn it off in Settings.',
      });
    };
    const turnOn = () => {
      wanted.current = true;
      setOn(true);
      setSaid('Streamer-safe on. Amounts are hidden.');
      otherTabs.current?.postMessage('on');
      void save(true).then((saved) => {
        if (saved.ok) return;
        toast({
          tone: 'warning',
          title: 'Streamer-safe is on until you leave this page.',
          body: `We couldn’t save it. ${saved.message}`,
        });
      });
    };
    const turnOff = (sure: boolean, whenLive: () => void = explain) => {
      wanted.current = false;
      void save(false, sure).then((saved) => {
        // Turned on again while this was under way.
        if (wanted.current) return;
        if (saved.ok) {
          setSaid('Streamer-safe off.');
          startTransition(() => {
            setOn(false);
            router.refresh();
          });
          return;
        }
        wanted.current = true;
        if (saved.code === 'live' || saved.code === 'maybe_live') {
          liveNow.current = saved.code === 'live' ? 'live' : 'maybe';
          setLive(liveNow.current);
          whenLive();
          return;
        }
        toast({ tone: 'danger', title: 'Streamer-safe is still on.', body: saved.message });
      });
    };
    const endHold = () => {
      if (timer.current === undefined) return false;
      clearTimeout(timer.current);
      timer.current = undefined;
      setHolding(false);
      return true;
    };
    const startHold = () => {
      if (timer.current !== undefined) return;
      setHolding(true);
      timer.current = setTimeout(() => {
        timer.current = undefined;
        setHolding(false);
        turnOff(true);
      }, HOLD_MS);
    };
    return { on, live, holding, turnOn, turnOff, startHold, endHold, explain };
  }, [on, live, holding, setOn, toast, router]);

  const onKey = useEffectEvent((event: KeyboardEvent) => {
    if (event.key.toLowerCase() !== 's' || event.repeat || !isShortcut(event)) return;
    if (!on) control.turnOn();
    else if (live) control.startHold();
    else control.turnOff(false);
  });
  const onKeyUp = useEffectEvent((event: KeyboardEvent) => {
    if (event.key.toLowerCase() === 's' && control.endHold()) control.explain();
  });
  const letGo = useEffectEvent(() => void control.endHold());
  const fromAnotherTab = useEffectEvent(() => {
    wanted.current = true;
    setOn(true);
  });
  /** Nobody asked for it on this page: the server turned it on. */
  const turnedOnForThem = useEffectEvent(() => {
    if (wanted.current) return;
    wanted.current = true;
    const title = live
      ? `${liveWords(live)}, so streamer-safe mode is on.`
      : 'Streamer-safe mode is on.';
    setSaid(`${title} Amounts are hidden.`);
    toast({ title, body: 'Amounts stay hidden until you turn it off.' });
  });

  useLayoutEffect(() => {
    liveNow.current = live;
  }, [live]);
  // Whatever turned it on: nothing this page was sent before stays in it.
  useLayoutEffect(() => {
    if (on) dropSentValues();
  }, [on]);
  useEffect(() => {
    if (on) turnedOnForThem();
  }, [on]);

  useEffect(() => {
    if (!shortcut) return;
    const down = (event: KeyboardEvent) => onKey(event);
    const up = (event: KeyboardEvent) => onKeyUp(event);
    const blur = () => letGo();
    document.addEventListener('keydown', down);
    document.addEventListener('keyup', up);
    window.addEventListener('blur', blur);
    return () => {
      document.removeEventListener('keydown', down);
      document.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
    };
  }, [shortcut]);
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = () => fromAnotherTab();
    otherTabs.current = channel;
    return () => {
      otherTabs.current = undefined;
      channel.close();
    };
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);

  return (
    <SafeControlContext value={control}>
      {on ? <div className={styles.line} data-streamer-safe-line="" aria-hidden="true" /> : null}
      {children}
      <span className="sp-visually-hidden" role="status">
        {said}
      </span>
    </SafeControlContext>
  );
}

/** The LIVE indicator (design 7.2), while we see them live. */
export function LiveNow() {
  const { live } = useSafeControl();
  return live ? <LiveIndicator label={live === 'maybe' ? 'Maybe live' : 'Live'} /> : null;
}

/**
 * The top bar's toggle (design 8.1). It reads "Streamer-safe on" while on, so a look at it says
 * the window is safe to share. While live, the bar under it fills as the button is held.
 */
export function StreamerSafeToggle() {
  const { on, live, holding, turnOn, turnOff, startHold, endHold, explain } = useSafeControl();
  const guarded = on && live !== null;
  const key = useShortcutKey('s');
  /** The click that ends a finished hold is not another press. */
  const held = useRef(false);
  const isPress = (key: string) => key === 'Enter' || key === ' ';
  return (
    <span className={styles.control}>
      <span className={styles.toggle}>
        <Button
          variant="secondary"
          icon={on ? EyeOff : Eye}
          className={styles.button}
          aria-pressed={on}
          aria-keyshortcuts={key}
          data-streamer-safe-toggle=""
          onPointerDown={(event) => {
            held.current = guarded;
            if (guarded && event.button === 0) startHold();
          }}
          onPointerUp={endHold}
          onPointerLeave={endHold}
          onPointerCancel={endHold}
          onContextMenu={(event) => {
            // A long press on a phone opens a menu over the bar.
            if (guarded) event.preventDefault();
          }}
          onKeyDown={(event) => {
            if (!isPress(event.key) || !guarded) return;
            event.preventDefault();
            if (!event.repeat) startHold();
          }}
          onKeyUp={(event) => {
            if (isPress(event.key) && endHold()) explain();
          }}
          onBlur={endHold}
          onClick={() => {
            const wasHeld = held.current;
            held.current = false;
            if (guarded) explain();
            else if (!wasHeld) (on ? () => turnOff(false) : turnOn)();
          }}
        >
          <span className={styles.label}>{on ? 'Streamer-safe on' : 'Streamer-safe'}</span>
        </Button>
        <span className={styles.track} aria-hidden="true">
          <span className={`${styles.fill} sp-hold-bar`} data-holding={holding} />
        </span>
      </span>
      <ShortcutHint keys={['s']} />
    </span>
  );
}
