import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { CONSOLE_NAV, DASHBOARD_NAV } from './chrome/nav';
import { CONSOLE_CONTROLS } from './console-ui/controls-list';
import { dashboardControls } from './dashboard-ui/controls-list';
import { gameKey } from './dashboard-ui/places';

const GAMES = ['Horror game', 'Cozy platformer', 'SZR racing', 'A fourth'];
const all = dashboardControls(GAMES).flatMap(({ controls }) => controls);

/** Every key that a control in these folders answers to, with the files it is in. */
function keysOfControls(folders: readonly string[]): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const folder of folders) {
    const root = path.join(import.meta.dirname, folder);
    for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
      if (!file.endsWith('.tsx')) continue;
      const source = readFileSync(path.join(root, file), 'utf8');
      for (const [, one, two, three] of source.matchAll(
        /(?:shortcut="([^"]+)"|useShortcutKey\('([^']+)'\)|'?aria-keyshortcuts'?[:=]\s*["']([^"']+)["'])/g,
      )) {
        const key = one ?? two ?? three ?? '';
        found.set(key, [...(found.get(key) ?? []), path.posix.join(folder, file)]);
      }
    }
  }
  return found;
}

describe('dashboard shortcuts (design 8.2)', () => {
  it('lists what the design lists, and no more', () => {
    expect(all.map(({ keys }) => keys.join(' '))).toEqual([
      'c',
      '1',
      '2',
      '3',
      'g h',
      'g m',
      'g c',
      'g t',
      'g i',
      'g s',
      't',
      's',
      '?',
      'Esc',
    ]);
    expect(DASHBOARD_NAV.map(({ goKey }) => goKey)).toEqual(['h', 'm', 'c', 't', 'i', 's']);
    expect([0, 1, 2, 3].map(gameKey)).toEqual(['1', '2', '3', undefined]);
  });

  it('gives a key only to copying, going somewhere, and hiding amounts: never to money', () => {
    // Every key a control of the dashboard answers to is written down here, so a new one is
    // weighed against the list of what must never have one (design 8.2).
    const allowed = new Map([
      ['c', ['app/dashboard/page.tsx']],
      ['s', ['dashboard-ui/streamer-safe.tsx']],
      ['t', ['dashboard-ui/tagged-link-maker.tsx']],
      ['?', ['dashboard-ui/shortcuts.tsx']],
    ]);
    expect(keysOfControls(['app/dashboard', 'dashboard-ui'])).toEqual(allowed);
  });
});

describe('console shortcuts (design 8.2)', () => {
  it('lists what the design lists, and no more', () => {
    expect(
      CONSOLE_CONTROLS.flatMap(({ controls }) => controls).map(({ keys }) => keys.join(' ')),
    ).toEqual([
      ...['g q', 'g l', 'g c', 'g r', 'g d', 'g p', 'g m', 'g k', 'g a'],
      ...['/', 'j', 'k', 'Enter', 'x', 'Esc'],
      ...['Ctrl K', '?', 'Esc'],
    ]);
    const keyOf = Object.fromEntries(
      CONSOLE_NAV.flatMap(({ goKey, label }) => (goKey ? [[goKey, label]] : [])),
    );
    expect(keyOf).toEqual({
      ...{ q: 'Queue', l: 'Leads', c: 'Creators', r: 'Releases', d: 'Disputes', p: 'Payouts' },
      ...{ m: 'Messages', k: 'Kill switches', a: 'Audit log' },
    });
  });

  it('gives a key only to going somewhere, moving and searching: never to a change', () => {
    // Approving or exporting a batch, marking paid, refunds, suspensions, kill switches, referral
    // corrections, publishing a release and overlay addresses never have a key (design 8.2). So
    // whatever answers to one is written down here, and a new one is weighed against that list.
    expect(keysOfControls(['app/console', 'console-ui'])).toEqual(
      new Map([
        [
          '/',
          [
            'app/console/(shell)/audit-log/page.tsx',
            'app/console/(shell)/creators/pages/page.tsx',
            'console-ui/finder.tsx',
          ],
        ],
        ['Escape', ['console-ui/queue.tsx']],
        ['Control+K Meta+K', ['console-ui/shortcuts.tsx']],
        ['?', ['console-ui/shortcuts.tsx']],
      ]),
    );
  });
});
