'use client';

import {
  Button,
  Dialog,
  IconButton,
  Keycap,
  ShortcutsProvider,
  useShortcutKey,
} from '@sp/ui/components';
import { Keyboard, Search } from 'lucide-react';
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
  useSyncExternalStore,
  type MouseEvent,
  type ReactNode,
} from 'react';

import { ControlRows } from '../chrome/controls';
import { CONSOLE_NAV } from '../chrome/nav';
import { controlFor, dialogOpen, isShortcut, useShortcutKeys } from '../chrome/shortcut-keys';
import { MAIN_ID } from '../chrome/skip-link';
import { CONSOLE_CONTROLS } from './controls-list';
import { ConsolePalette } from './palette';
import styles from './shortcuts.module.css';

/** Where a founder switches the single keys off for themself. */
export const SHORTCUTS_SETTING = '/console/account#shortcuts';

/** What `j` and `k` move through: a table's rows, and the items of the queue. */
const ROWS = 'main tr[data-row], main [data-list-row]';
/** The item of the queue that is open. */
const OPEN_ROW = '[data-shown]';

/**
 * Moves the keyboard to the next row on this page, or to the one before: from where it is, or from
 * the item that is open, or else to the first. False when there is none.
 */
function moveRow(step: 1 | -1): boolean {
  const all = [...document.querySelectorAll<HTMLElement>(ROWS)];
  const rows = all.filter((row) => row.getClientRects().length > 0);
  if (rows.length === 0) {
    // On a narrow screen the open item has taken the place of its list.
    const open = all.findIndex((row) => row.matches(OPEN_ROW));
    const next = open < 0 ? undefined : all[open + step];
    next?.click();
    return next !== undefined;
  }
  const focused = rows.findIndex((row) => row.contains(document.activeElement));
  const from = focused < 0 ? rows.findIndex((row) => row.matches(OPEN_ROW)) : focused;
  rows[from < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, from + step))]?.focus();
  return true;
}

/** Back from an open item: to its row beside it, or to the list that it took the place of. */
function closeItem(): boolean {
  const row = document.querySelector<HTMLElement>(`main [data-list-row]${OPEN_ROW}`);
  if (row && row.getClientRects().length > 0 && !row.contains(document.activeElement)) {
    row.focus();
    return true;
  }
  const back = controlFor('Escape');
  back?.click();
  return back !== undefined;
}

const isMac = () => navigator.userAgent.includes('Mac');
const nothing = () => () => undefined;
const useMac = () => useSyncExternalStore(nothing, isMac, () => false);

/** Opens the palette or the list of keys, from where the keyboard is. */
type Open = (what: 'palette' | 'controls', from: Element | null) => void;
const OpenContext = createContext<Open>(() => undefined);

/**
 * The console's keys (design 8.2): the command palette from anywhere, and single keys that go to a
 * section, move through a list, focus its search or show what the keys are. Nothing here changes
 * anything: what does goes through a dialog whose button names it.
 */
export function ConsoleShortcuts({
  on,
  children,
}: {
  /** The founder has the single keys on (WCAG 2.1.4). The palette's works all the same. */
  on: boolean;
  children: ReactNode;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const [showing, setShowing] = useState<'palette' | 'controls' | null>(null);
  /** How often the palette was opened: each time it starts with nothing typed. */
  const [times, setTimes] = useState(0);
  /** Where the keyboard goes when it closes: back to where it was, unless a page was picked. */
  const from = useRef<HTMLElement>(null);
  const open: Open = useCallback((what, element) => {
    from.current = element instanceof HTMLElement ? element : null;
    if (what === 'palette') setTimes((before) => before + 1);
    setShowing(what);
  }, []);

  const go = (key: string) => {
    const section = CONSOLE_NAV.find((item) => item.goKey === key);
    if (section && section.href !== pathname) router.push(section.href);
  };
  const press = (key: string): boolean => {
    if (key === '?') {
      open('controls', document.activeElement);
      return true;
    }
    if (key === '/') {
      const search = controlFor('/');
      search?.focus();
      if (search instanceof HTMLInputElement) search.select();
      return search !== undefined;
    }
    return (key === 'j' || key === 'k') && moveRow(key === 'j' ? 1 : -1);
  };
  const started = useShortcutKeys({ on, go, press });

  const onKey = useEffectEvent((event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      // A menu that is open closes on it, and nothing else does.
      if (document.querySelector('[data-site-menu] [aria-expanded="true"]')) return;
      if (on && !event.repeat && isShortcut(event) && closeItem()) event.preventDefault();
      return;
    }
    if (event.key.toLowerCase() !== 'k' || event.altKey || event.shiftKey) return;
    if (event.ctrlKey === event.metaKey || event.isComposing || event.defaultPrevented) return;
    if (showing === 'palette') {
      event.preventDefault();
      setShowing(null);
    } else if (!dialogOpen()) {
      event.preventDefault();
      open('palette', document.activeElement);
    }
  });
  useEffect(() => {
    const listen = (event: KeyboardEvent) => onKey(event);
    document.addEventListener('keydown', listen);
    return () => document.removeEventListener('keydown', listen);
  }, []);

  return (
    <ShortcutsProvider on={on} started={started}>
      <OpenContext value={open}>{children}</OpenContext>
      <ConsolePalette
        key={times}
        open={showing === 'palette'}
        onOpenChange={(next) => setShowing(next ? 'palette' : null)}
        onPick={(href) => {
          from.current = document.getElementById(MAIN_ID);
          setShowing(null);
          router.push(href);
        }}
        returnFocus={from}
      />
      <Dialog
        open={showing === 'controls'}
        onOpenChange={(next) => setShowing(next ? 'controls' : null)}
        returnFocus={from}
        toRead
        title="Controls"
        description="Keyboard shortcuts for the console. Single keys are off while you type."
        footer={
          <Link href={SHORTCUTS_SETTING} className="sp-tap" onClick={() => setShowing(null)}>
            Turn them off in your account
          </Link>
        }
      >
        <ControlRows groups={CONSOLE_CONTROLS} />
      </Dialog>
    </ShortcutsProvider>
  );
}

/** Opens the palette from the top bar: a button with its keys, or on a small screen an icon. */
export function PaletteButton() {
  const open = useContext(OpenContext);
  const mac = useMac();
  const opens = {
    'aria-haspopup': 'dialog' as const,
    'aria-keyshortcuts': 'Control+K Meta+K',
    onClick: (event: MouseEvent<HTMLButtonElement>) => open('palette', event.currentTarget),
  };
  return (
    <>
      <Button size="sm" icon={Search} className={styles.wide} {...opens}>
        Search
        <span className={styles.keys} aria-hidden="true">
          <Keycap>{mac ? '⌘' : 'Ctrl'}</Keycap>
          <Keycap>K</Keycap>
        </span>
      </Button>
      <IconButton icon={Search} label="Search" className={styles.narrow} {...opens} />
    </>
  );
}

/** Opens the list of keys, for a founder who has not found `?` yet. */
export function ControlsButton() {
  const open = useContext(OpenContext);
  const key = useShortcutKey('?');
  if (!key) return null;
  return (
    <span className={styles.wide}>
      <IconButton
        icon={Keyboard}
        label="Keyboard shortcuts"
        aria-haspopup="dialog"
        aria-keyshortcuts={key}
        onClick={(event) => open('controls', event.currentTarget)}
      />
    </span>
  );
}
