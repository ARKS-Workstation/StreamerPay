'use client';

import { Icon, ShortcutHint, useShortcuts } from '@sp/ui/components';
import {
  ArrowLeftRight,
  Banknote,
  ChartColumn,
  CircleQuestionMark,
  Gamepad2,
  House,
  Inbox,
  LogOut,
  MessageSquare,
  MonitorPlay,
  Package,
  Power,
  Scale,
  ScrollText,
  Settings,
  UserPlus,
  Users,
  UserSearch,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';

import styles from './chrome.module.css';
import { isCurrent, type NavIcon, type NavItem } from './nav';

export const NAV_ICONS: Record<NavIcon, LucideIcon> = {
  home: House,
  money: Banknote,
  content: MonitorPlay,
  tools: Wrench,
  invite: UserPlus,
  settings: Settings,
  help: CircleQuestionMark,
  signOut: LogOut,
  queue: Inbox,
  leads: UserSearch,
  creators: Users,
  releases: Package,
  games: Gamepad2,
  disputes: Scale,
  reconciliation: ArrowLeftRight,
  messages: MessageSquare,
  metrics: ChartColumn,
  switches: Power,
  audit: ScrollText,
};

/** Tab labels are `body-sm`, the smallest size for text a person must read (design 4.2). */
const TEXT = { header: 't-body', sidebar: 't-body', tabs: 't-body-sm', menu: 't-body' } as const;

/**
 * A layout's links as a list, the current page marked with `aria-current="page"` and the 2px
 * current-item line (design 2.4). `variant` picks the look: the header's row, a sidebar's column,
 * the dashboard's bottom tab bar, or the rows of an open menu. A sidebar shows a link's keys while
 * it is pointed at or focused, and all of them once `g` is pressed (design 8.2). An item that
 * posts ("Sign out") is a button in a form of its own, and looks as the links do.
 */
export function NavList({
  items,
  variant,
  root,
  onNavigate,
}: {
  items: readonly NavItem[];
  variant: 'header' | 'sidebar' | 'tabs' | 'menu';
  /** The section's home, current only on itself (the dashboard's Home). */
  root?: string;
  onNavigate?: () => void;
}) {
  const pathname = usePathname();
  const { started } = useShortcuts();
  return (
    <ul
      className={`${styles.navList} ${styles[`nav-${variant}`]}`}
      data-started={started ?? undefined}
    >
      {items.map((item) => {
        const current = isCurrent(item.href, pathname, root);
        const content = (
          <>
            {item.icon ? (
              <Icon icon={NAV_ICONS[item.icon]} size={variant === 'tabs' ? 20 : 16} />
            ) : null}
            <span className={TEXT[variant]}>{item.label}</span>
            {variant === 'sidebar' && item.goKey ? (
              <span className={styles.goKeys}>
                <ShortcutHint keys={['g', item.goKey]} />
              </span>
            ) : null}
          </>
        );
        const props = {
          href: item.href,
          className: styles.navLink,
          'aria-current': current ? ('page' as const) : undefined,
          onClick: onNavigate,
        };
        return (
          <li key={item.href}>
            {/*
             * A link to a part of a page ("/#games") is a plain link, so the browser moves the
             * keyboard's starting point there too (WCAG 2.4.3); the router would only scroll.
             */}
            {item.post ? (
              <form method="post" action={item.href}>
                <button type="submit" className={styles.navLink}>
                  {content}
                </button>
              </form>
            ) : item.fresh || item.href.includes('#') ? (
              <a {...props}>{content}</a>
            ) : (
              <Link {...props}>{content}</Link>
            )}
          </li>
        );
      })}
    </ul>
  );
}
