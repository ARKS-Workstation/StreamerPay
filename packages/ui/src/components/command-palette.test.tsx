// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CommandPalette, type PaletteGroup, type PaletteItem } from './index';

beforeEach(() => {
  // jsdom lays nothing out, so it has neither of these.
  Element.prototype.scrollIntoView ??= () => undefined;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});
afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  document.body.removeAttribute('style');
});

const SECTIONS: PaletteGroup = {
  title: 'Sections',
  items: [
    { id: 'queue', label: 'Queue', keys: ['g', 'q'] },
    { id: 'leads', label: 'Leads' },
  ],
};
const PEOPLE: PaletteGroup = {
  title: 'Creators',
  items: [{ id: 'maya', label: 'Maya', note: 'MAYA · Open' }],
};

describe('CommandPalette (design 7.2)', () => {
  /** A page with a button to open it; `found` answers what was typed. */
  function Page({
    found = () => [SECTIONS],
    onPick = () => undefined,
    ...rest
  }: {
    found?: (query: string) => PaletteGroup[];
    onPick?: (item: PaletteItem) => void;
    busy?: boolean;
    problem?: string | null;
  }) {
    const [open, setOpen] = useState(false);
    const [query, setQuery] = useState('');
    const button = useRef<HTMLButtonElement>(null);
    return (
      <>
        <button ref={button} onClick={() => setOpen(true)}>
          Search
        </button>
        <CommandPalette
          open={open}
          onOpenChange={setOpen}
          label="Search the console"
          placeholder="Find something"
          query={query}
          onQueryChange={setQuery}
          groups={found(query)}
          onPick={onPick}
          returnFocus={button}
          {...rest}
        />
      </>
    );
  }
  const open = async (page: React.ReactElement) => {
    const user = userEvent.setup();
    render(page);
    await user.click(screen.getByRole('button', { name: 'Search' }));
    return user;
  };
  const options = () => screen.queryAllByRole('option').map((one) => one.textContent);

  it('has the keyboard in its field, moves with the arrows, and opens with Enter', async () => {
    const onPick = vi.fn();
    const user = await open(<Page onPick={onPick} found={() => [SECTIONS, PEOPLE]} />);
    const dialog = screen.getByRole('dialog', { name: 'Search the console' });
    const field = within(dialog).getByRole('combobox', { name: 'Search the console' });
    expect(document.activeElement).toBe(field);
    // Its label is there to be seen (design 11), and is no second name.
    const label = screen
      .getAllByText('Search the console')
      .find((text) => text.closest('label')?.contains(field));
    expect(label?.closest('.sp-visually-hidden')).toBeNull();
    expect(dialog.getAttribute('aria-labelledby')).toBe(label?.id);
    const selected = () =>
      screen.getByRole('option', { selected: true }).querySelector('bdi')?.textContent;
    expect(selected()).toBe('Queue');
    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(selected()).toBe('Maya');
    // The last leads on to the first.
    await user.keyboard('{ArrowDown}');
    expect(selected()).toBe('Queue');
    // The browser's own Ctrl+K and Ctrl+N stay what they are.
    await user.keyboard('{Control>}n{/Control}');
    expect(selected()).toBe('Queue');
    await user.keyboard('{ArrowUp}{Enter}');
    expect(onPick).toHaveBeenCalledExactlyOnceWith(PEOPLE.items[0]);
    await user.keyboard('{ArrowDown}{Enter}');
    expect(onPick).toHaveBeenLastCalledWith(SECTIONS.items[0]);
    expect(document.activeElement).toBe(field);
  });

  it('shows what was found in its groups, with what more there is to know', async () => {
    const found = (query: string) => [
      { ...SECTIONS, items: query ? [] : SECTIONS.items },
      // By her address, which is nowhere on the screen: whoever answers knows best what was meant.
      { ...PEOPLE, items: query === 'lind@' ? PEOPLE.items : [] },
    ];
    const user = await open(<Page found={found} />);
    expect(screen.getByRole('group', { name: 'Sections' })).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'Creators' })).toBeNull();
    await user.keyboard('lind@');
    expect(options()).toEqual(['MayaMAYA · Open']);
    expect(screen.queryByRole('group', { name: 'Sections' })).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('1 result');
    await user.keyboard('x');
    expect(options()).toEqual([]);
    expect(screen.getByRole('status').textContent).toBe('No results for “lind@x”.');
  });

  it('says nothing of results while it looks, and says when it could not look', async () => {
    const user = await open(<Page found={() => []} busy />);
    await user.keyboard('maya');
    expect(screen.getByRole('status').textContent).toBe('');
    expect(screen.getByText('Searching')).toBeTruthy();
    cleanup();
    const again = await open(<Page found={() => []} problem="That didn’t work." />);
    await again.keyboard('maya');
    expect(screen.getByRole('status').textContent).toBe('That didn’t work.');
  });

  it('closes on Esc, and gives the keyboard back', async () => {
    const user = await open(<Page />);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Search' }));
  });
});
