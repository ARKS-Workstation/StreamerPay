'use client';

import { CommandPalette, type PaletteGroup, type PaletteItem } from '@sp/ui/components';
import { Banknote, Receipt, User, Users, UserSearch, type LucideIcon } from 'lucide-react';
import { useEffect, useMemo, useState, type RefObject } from 'react';

import { CONSOLE_PAGES } from '../chrome/nav';
import { NAV_ICONS } from '../chrome/nav-list';
import type { ConsoleFound } from '../lib/console-search';
import { consoleRequest, LOST_QUESTION } from './console-request';

/** Asks once a founder has stopped typing for this long. */
const ASK_AFTER_MS = 200;
/** Fewer letters find too many. */
const FEWEST_LETTERS = 2;

const KINDS: readonly { kind: keyof ConsoleFound; title: string; icon: LucideIcon }[] = [
  { kind: 'creators', title: 'Creators', icon: Users },
  { kind: 'leads', title: 'Leads', icon: UserSearch },
  { kind: 'others', title: 'Other people', icon: User },
  { kind: 'orders', title: 'Orders', icon: Receipt },
  { kind: 'batches', title: 'Payout batches', icon: Banknote },
];

type PageToOpen = PaletteItem & { href: string };

type Answer = { typed: string; found: ConsoleFound | null; problem: string | null };

/** What the server finds for `typed`; null until it has answered for these very letters. */
function useFound(typed: string): Answer | null {
  const [answer, setAnswer] = useState<Answer | null>(null);
  useEffect(() => {
    if (typed.length < FEWEST_LETTERS) return undefined;
    let stale = false;
    const timer = setTimeout(async () => {
      const result = await consoleRequest<ConsoleFound>(
        '/console/api/search',
        { find: typed },
        LOST_QUESTION,
      );
      if (stale) return;
      setAnswer({
        typed,
        found: result.ok ? result.value : null,
        problem: result.ok ? null : result.message,
      });
    }, ASK_AFTER_MS);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [typed]);
  return answer?.typed === typed ? answer : null;
}

/**
 * The command palette (design 7.2, 8.2): the console's own pages at once, and creators, leads, other
 * people, orders by their ID and payout batches as the server finds them. It only opens pages: nothing in
 * it changes anything.
 */
export function ConsolePalette({
  open,
  onOpenChange,
  onPick,
  returnFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Goes to a page, by its address. */
  onPick: (href: string) => void;
  returnFocus: RefObject<HTMLElement | null>;
}) {
  const [query, setQuery] = useState('');
  const typed = query.trim();
  const answer = useFound(typed);

  const groups = useMemo(() => {
    const word = typed.toLowerCase();
    const pages = CONSOLE_PAGES.filter(({ label }) => label.toLowerCase().includes(word));
    const found = KINDS.map(({ kind, title, icon }): PaletteGroup<PageToOpen> => ({
      title,
      items: (answer?.found?.[kind] ?? []).map((hit) => ({ icon, ...hit })),
    }));
    return [
      {
        title: 'Pages',
        items: pages.map(({ href, label, icon, goKey }) => ({
          id: href,
          href,
          label,
          ...(icon ? { icon: NAV_ICONS[icon] } : {}),
          ...(goKey ? { keys: ['g', goKey] } : {}),
        })),
      },
      ...found,
    ];
  }, [typed, answer]);

  return (
    <CommandPalette
      open={open}
      onOpenChange={onOpenChange}
      label="Search the console"
      placeholder="A page, a name, an address, a code, an order’s ID"
      query={query}
      onQueryChange={setQuery}
      groups={groups}
      busy={typed.length >= FEWEST_LETTERS && answer === null}
      problem={answer?.problem ?? null}
      onPick={({ href }) => onPick(href)}
      returnFocus={returnFocus}
    />
  );
}
