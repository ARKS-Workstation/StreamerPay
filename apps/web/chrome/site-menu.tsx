'use client';

import { IconButton } from '@sp/ui/components';
import { useAnimated } from '@sp/ui/motion';
import { Menu, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';

import styles from './chrome.module.css';
import type { NavItem } from './nav';
import { NavList } from './nav-list';

/**
 * The menu icon button that holds a layout's links on small screens (design 7.3: below `md` in
 * the public header; Invite and Settings in the dashboard's top bar below `lg`). A disclosure,
 * not an ARIA menu: these are page links. Esc or a click outside closes it and puts focus back
 * on the button; following a link closes it. It drops in with the menu motion (design 6.2).
 */
export function SiteMenu({
  items,
  label,
  root,
}: {
  items: readonly NavItem[];
  /** The button's name and the list's label ("Menu"). */
  label: string;
  root?: string;
}) {
  const [open, setOpen] = useState(false);
  const animated = useAnimated();
  const id = useId();
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      button.current?.focus();
    };
    const onPointer = (event: PointerEvent) => {
      if (!wrap.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointer);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointer);
    };
  }, [open]);

  return (
    <div className={styles.menu} ref={wrap} data-site-menu="">
      <IconButton
        ref={button}
        icon={open ? X : Menu}
        label={label}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((o) => !o)}
      />
      <nav
        id={id}
        aria-label={label}
        className={`${styles.menuPanel} ${animated ? 'sp-pop-enter' : ''}`}
        hidden={!open}
      >
        <NavList items={items} variant="menu" root={root} onNavigate={() => setOpen(false)} />
      </nav>
    </div>
  );
}
