'use client';

import {
  copyText,
  Dialog,
  IconButton,
  ShortcutsProvider,
  useShortcutKey,
  useToast,
} from '@sp/ui/components';
import { Keyboard } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import { DASHBOARD_NAV } from '../chrome/nav';
import { ControlsList } from './controls-list';
import { isShortcut } from './keys';
import { gameKey, SHORTCUTS_ID, TAGGED_LINK_ID } from './places';
import styles from './shortcuts.module.css';

/** What `c` and `1` to `3` copy on a page that does not show it. */
export interface ShortcutLinks {
  code: string;
  /** In dashboard order. */
  games: readonly { title: string; url: string }[];
}

/** After `g`, how long the key that says where to may take. */
const SEQUENCE_MS = 1000;

const ShowControlsContext = createContext<(from: HTMLElement | null) => void>(() => undefined);

/** The control on this page that has `key`, where there is one to be seen. */
const controlFor = (key: string): HTMLElement | undefined =>
  [...document.querySelectorAll<HTMLElement>(`[aria-keyshortcuts="${key}"]`)].find(
    (control) => control.getClientRects().length > 0,
  );

/**
 * The dashboard's shortcuts (design 8.2): copy the code or a game's link, make a tagged link, go
 * to a section, show the list. `s` belongs to streamer-safe mode (`streamer-safe.tsx`). Where the
 * page shows a control, its key presses it, so it answers in its own way; elsewhere a toast says
 * what was copied. Nothing here moves money, and nothing here may (8.2).
 *
 * It hears a key before anything else on the page does, so the second key of a sequence does not
 * also do what it does alone.
 */
export function DashboardShortcuts({
  on,
  links,
  children,
}: {
  /** The creator can switch them off (WCAG 2.1.4). */
  on: boolean;
  links: ShortcutLinks | null;
  children: ReactNode;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  /** Where the keyboard was when the list opened, to go back to when it closes. */
  const from = useRef<HTMLElement>(null);
  const [started, setStarted] = useState<'g' | null>(null);
  const startedAt = useRef(-Infinity);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const show = useCallback((element: HTMLElement | null) => {
    from.current = element;
    setOpen(true);
  }, []);
  const copy = async (key: string, text: string, what: string) => {
    const control = controlFor(key);
    if (control) {
      control.click();
    } else if (await copyText(text)) {
      toast({ tone: 'success', title: `Copied ${what}.` });
    } else {
      toast({ tone: 'warning', title: 'We couldn’t copy that.', body: text });
    }
  };
  /** Does what `key` does alone. False when that is nothing. */
  const press = (key: string): boolean => {
    if (key === '?') {
      show(document.activeElement as HTMLElement | null);
      return true;
    }
    if (key === 't') {
      const tag = controlFor(key);
      if (tag) tag.focus();
      else router.push(`/dashboard#${TAGGED_LINK_ID}`);
      return true;
    }
    if (key === 'c' && links) {
      void copy(key, links.code, `your code, ${links.code}`);
      return true;
    }
    const game = links?.games.find((_, at) => gameKey(at) === key);
    if (!game) return false;
    void copy(key, game.url, `your ${game.title} link`);
    return true;
  };

  const onKey = useEffectEvent((event: KeyboardEvent) => {
    // A key held down is one press, and Shift is on its way to another key.
    if (event.repeat || event.key === 'Shift') return;
    const going = event.timeStamp - startedAt.current <= SEQUENCE_MS;
    clearTimeout(timer.current);
    startedAt.current = -Infinity;
    setStarted(null);
    // Tab, Enter and the like keep their own work, and end a sequence.
    if (!isShortcut(event) || !/^\S$/u.test(event.key)) return;
    const key = event.key.toLowerCase();
    if (key === 'g') {
      startedAt.current = event.timeStamp;
      setStarted('g');
      timer.current = setTimeout(() => setStarted(null), SEQUENCE_MS);
    } else if (going) {
      event.preventDefault();
      const section = DASHBOARD_NAV.find((item) => item.goKey === key);
      if (section && section.href !== pathname) router.push(section.href);
    } else if (press(key)) {
      event.preventDefault();
    }
  });
  useEffect(() => {
    if (!on) return;
    const listen = (event: KeyboardEvent) => onKey(event);
    document.addEventListener('keydown', listen, { capture: true });
    return () => document.removeEventListener('keydown', listen, { capture: true });
  }, [on]);
  useEffect(() => () => clearTimeout(timer.current), []);

  return (
    <ShortcutsProvider on={on} started={started}>
      <ShowControlsContext value={show}>{children}</ShowControlsContext>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        returnFocus={from}
        toRead
        title="Controls"
        description="Keyboard shortcuts for your dashboard. They’re off while you type."
        footer={
          <Link
            href={`/dashboard/settings#${SHORTCUTS_ID}`}
            className="sp-tap"
            onClick={() => setOpen(false)}
          >
            Turn them off in Settings
          </Link>
        }
      >
        <ControlsList games={links?.games.map((game) => game.title) ?? []} />
      </Dialog>
    </ShortcutsProvider>
  );
}

/** Opens the list from the top bar, for someone who has not found `?` yet. */
export function ControlsButton() {
  const show = useContext(ShowControlsContext);
  const key = useShortcutKey('?');
  if (!key) return null;
  return (
    <span className={styles.button}>
      <IconButton
        icon={Keyboard}
        label="Keyboard shortcuts"
        aria-haspopup="dialog"
        aria-keyshortcuts={key}
        onClick={(event) => show(event.currentTarget)}
      />
    </span>
  );
}
