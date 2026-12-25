'use client';

import * as RadixDialog from '@radix-ui/react-dialog';
import { Command } from 'cmdk';
import { Search, type LucideIcon } from 'lucide-react';
import type { RefObject } from 'react';

import styles from './command-palette.module.css';
import field from './field.module.css';
import { Icon } from './icon';
import { Loader } from './loader';
import { ShortcutHint } from './shortcuts';

/** Something that the palette finds, and opens. */
export interface PaletteItem {
  /** Its own among all that is shown. */
  id: string;
  label: string;
  /** More about it, beside the name: a code, an address, where it stands. */
  note?: string;
  icon?: LucideIcon;
  /** The keys that open it without the palette, one after the other. */
  keys?: readonly string[];
}

export interface PaletteGroup<Item extends PaletteItem = PaletteItem> {
  title: string;
  items: readonly Item[];
}

/**
 * The console's command palette (design 7.2) on cmdk: 640px wide, a fifth of the window from the
 * top. The keyboard stays in the field: the arrows move through what was found, Enter opens it, and
 * Esc closes. Whoever shows it decides what is found for what was typed; empty groups do not show.
 * It opens and closes at once, as everything in the console does (6.3).
 */
export function CommandPalette<Item extends PaletteItem>({
  open,
  onOpenChange,
  label,
  placeholder,
  query,
  onQueryChange,
  groups,
  busy = false,
  problem = null,
  onPick,
  returnFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** What it is: the label of its field, and the dialog's name. */
  label: string;
  placeholder: string;
  query: string;
  onQueryChange: (query: string) => void;
  groups: readonly PaletteGroup<Item>[];
  /** An answer is on its way. */
  busy?: boolean;
  /** Why there may be more than this shows. */
  problem?: string | null;
  onPick: (item: Item) => void;
  /** Takes the keyboard when it closes. */
  returnFocus: RefObject<HTMLElement | null>;
}) {
  const typed = query.trim();
  const shown = groups.filter(({ items }) => items.length > 0);
  const count = shown.reduce((sum, { items }) => sum + items.length, 0);
  const nothing = count === 0 && !busy && problem === null && typed !== '';
  return (
    <RadixDialog.Root open={open} onOpenChange={onOpenChange}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className={styles.scrim} />
        <RadixDialog.Content
          className={styles.content}
          aria-describedby={undefined}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            returnFocus.current?.focus();
          }}
        >
          <Command label={label} shouldFilter={false} vimBindings={false} loop>
            <div className={styles.head}>
              <label className={field.field}>
                <RadixDialog.Title asChild>
                  <span className={`t-label ${field.label}`}>{label}</span>
                </RadixDialog.Title>
                <span className={`${field.control} ${field.hasPrefix}`}>
                  <Icon icon={Search} size={16} className={field.prefix} />
                  <Command.Input
                    value={query}
                    onValueChange={onQueryChange}
                    placeholder={placeholder}
                    maxLength={200}
                    autoComplete="off"
                    className={`t-body ${field.input}`}
                  />
                </span>
              </label>
              {busy ? (
                <span className={styles.busy}>
                  <Loader label="Searching" />
                </span>
              ) : null}
            </div>
            <Command.List className={styles.list} label="Results" hidden={count === 0}>
              {shown.map(({ title, items }) => (
                <Command.Group
                  key={title}
                  value={title}
                  heading={<span className={`t-eyebrow ${styles.heading}`}>{title}</span>}
                >
                  {items.map((item) => (
                    <Command.Item
                      key={item.id}
                      value={item.id}
                      onSelect={() => onPick(item)}
                      className={styles.item}
                      data-palette-item=""
                    >
                      {item.icon ? <Icon icon={item.icon} size={16} /> : null}
                      <bdi className={`t-body ${styles.label}`}>{item.label}</bdi>
                      {item.note ? (
                        <bdi className={`t-body-sm ${styles.note}`}>{item.note}</bdi>
                      ) : null}
                      {item.keys ? (
                        <span className={styles.keys}>
                          <ShortcutHint keys={item.keys} />
                        </span>
                      ) : null}
                    </Command.Item>
                  ))}
                </Command.Group>
              ))}
            </Command.List>
            <p
              role="status"
              className={
                nothing || problem !== null ? `t-body-sm ${styles.says}` : 'sp-visually-hidden'
              }
            >
              {problem ??
                (nothing
                  ? `No results for “${typed}”.`
                  : busy || typed === ''
                    ? ''
                    : count === 1
                      ? '1 result'
                      : `${count} results`)}
            </p>
          </Command>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
