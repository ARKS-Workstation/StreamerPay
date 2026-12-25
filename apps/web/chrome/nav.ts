import { SIGN_OUT_PATH } from '../lib/paths';

/** The icons the layouts' links use (design 5.5 mapping), by name: `nav-list.tsx` draws them. */
export type NavIcon =
  | 'home'
  | 'money'
  | 'content'
  | 'tools'
  | 'invite'
  | 'settings'
  | 'help'
  | 'signOut'
  | 'queue'
  | 'leads'
  | 'creators'
  | 'releases'
  | 'games'
  | 'disputes'
  | 'reconciliation'
  | 'messages'
  | 'metrics'
  | 'switches'
  | 'audit';

/** One link in a layout's navigation: plain data, so a server layout can hand it to the client. */
export interface NavItem {
  href: string;
  label: string;
  icon?: NavIcon;
  /** After `g`, the key that goes here (design 8.2). */
  goKey?: string;
  /** A button that posts to `href`, for what is no page to go to. */
  post?: true;
  /**
   * Opens as a new document. What a page may load is decided when it is opened, so a link to one
   * that may load more, as for the bot check of a sign-in, cannot go through the router.
   */
  fresh?: true;
}

/**
 * The public header (design 7.3): "Games", "For streamers" (or "Dashboard" for a signed-in
 * creator), "Help", which stays in the same place on every page (WCAG 3.2.6), and "Library", which
 * asks for the email code of whoever is signed out.
 */
export function publicNav(viewer: { creator: boolean }): NavItem[] {
  return [
    { href: '/#games', label: 'Games' },
    viewer.creator
      ? { href: '/dashboard', label: 'Dashboard' }
      : { href: '/join', label: 'For streamers' },
    { href: '/help', label: 'Help' },
    { href: '/library', label: 'Library', fresh: true },
  ];
}

/** The public footer's links (design 7.3). */
export const FOOTER_NAV: readonly NavItem[] = [
  { href: '/help', label: 'Help' },
  { href: '/terms', label: 'Terms' },
  { href: '/privacy', label: 'Privacy' },
  { href: '/disclosure', label: 'Disclosure guidelines' },
  { href: '/about', label: 'About' },
  { href: '/contact', label: 'Contact' },
];

/**
 * The creator dashboard (design 5.2, 7.3): Home, Money, Content, Tools, Invite and Settings in
 * the sidebar from `lg` up; below it the first four are the bottom tab bar and Invite and
 * Settings live in the top-bar menu.
 */
export const DASHBOARD_NAV: readonly NavItem[] = [
  { href: '/dashboard', label: 'Home', icon: 'home', goKey: 'h' },
  { href: '/dashboard/money', label: 'Money', icon: 'money', goKey: 'm' },
  { href: '/dashboard/content', label: 'Content', icon: 'content', goKey: 'c' },
  { href: '/dashboard/tools', label: 'Tools', icon: 'tools', goKey: 't' },
  { href: '/dashboard/invite', label: 'Invite', icon: 'invite', goKey: 'i' },
  { href: '/dashboard/settings', label: 'Settings', icon: 'settings', goKey: 's' },
];

/** Help and the way out: at the sidebar's foot, and last in the top-bar menu below `lg`. */
export const DASHBOARD_FOOT: readonly NavItem[] = [
  { href: '/help', label: 'Help', icon: 'help' },
  { href: SIGN_OUT_PATH, label: 'Sign out', icon: 'signOut', post: true },
];

/** How many dashboard sections the bottom tab bar holds below `lg` (design 5.2). */
export const DASHBOARD_TABS = 4;

/**
 * The ops console's sidebar (plan 14.2, design 7.3): the §14.2 sections in the design's order,
 * with Games after Releases and Metrics after Messages.
 */
export const CONSOLE_NAV: readonly NavItem[] = [
  { href: '/console/queue', label: 'Queue', icon: 'queue', goKey: 'q' },
  { href: '/console/leads', label: 'Leads', icon: 'leads', goKey: 'l' },
  { href: '/console/creators', label: 'Creators', icon: 'creators', goKey: 'c' },
  { href: '/console/releases', label: 'Releases', icon: 'releases', goKey: 'r' },
  { href: '/console/games', label: 'Games', icon: 'games' },
  { href: '/console/disputes', label: 'Disputes', icon: 'disputes', goKey: 'd' },
  { href: '/console/payouts', label: 'Payouts', icon: 'money', goKey: 'p' },
  { href: '/console/reconciliation', label: 'Reconciliation', icon: 'reconciliation' },
  { href: '/console/messages', label: 'Messages', icon: 'messages', goKey: 'm' },
  { href: '/console/metrics', label: 'Metrics', icon: 'metrics' },
  { href: '/console/switches', label: 'Kill switches', icon: 'switches', goKey: 'k' },
  { href: '/console/settings', label: 'Settings', icon: 'settings' },
  { href: '/console/audit-log', label: 'Audit log', icon: 'audit', goKey: 'a' },
];

/**
 * Every page of the console with an address of its own, for the command palette (design 7.2): the
 * sections, and what is under one of them. A test compares it with the pages there are.
 */
export const CONSOLE_PAGES: readonly NavItem[] = [
  ...CONSOLE_NAV,
  { href: '/console/queue/decided', label: 'Decided items', icon: 'queue' },
  { href: '/console/creators/pages', label: 'Reported pages', icon: 'creators' },
  { href: '/console/games/copies', label: 'Free copies', icon: 'games' },
  { href: '/console/games/launches', label: 'Launches', icon: 'games' },
  { href: '/console/messages/answers', label: 'Answer bank', icon: 'messages' },
  { href: '/console/messages/terms', label: 'New Creator Terms', icon: 'messages' },
  { href: '/console/messages/terms/privacy', label: 'New Privacy Policy', icon: 'messages' },
  {
    href: '/console/messages/terms/transfer',
    label: 'A game moves to another company',
    icon: 'messages',
  },
  { href: '/console/metrics/activation', label: 'Days to activation', icon: 'metrics' },
  { href: '/console/metrics/invites', label: 'Invites', icon: 'metrics' },
  { href: '/console/account', label: 'Your account and passkeys', icon: 'settings' },
];

/**
 * Whether `href` is the page at `pathname` or one of its sub-pages. A section's root (the
 * dashboard's Home) is current only on itself, not under its siblings; a link with a fragment
 * (`/#games`) points into a page and is never current.
 */
export function isCurrent(href: string, pathname: string, root?: string): boolean {
  if (href.includes('#')) return false;
  const path = pathname.replace(/\/+$/, '') || '/';
  if (href === root || href === '/') return path === href;
  return path === href || path.startsWith(`${href}/`);
}
