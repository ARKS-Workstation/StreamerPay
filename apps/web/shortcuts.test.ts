import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { DASHBOARD_NAV } from './chrome/nav';
import { dashboardControls } from './dashboard-ui/controls-list';
import { gameKey } from './dashboard-ui/places';

const GAMES = ['Horror game', 'Cozy platformer', 'SZR racing', 'A fourth'];
const all = dashboardControls(GAMES).flatMap(({ controls }) => controls);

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
    const found = new Map<string, string[]>();
    for (const folder of ['app/dashboard', 'dashboard-ui']) {
      const root = path.join(import.meta.dirname, folder);
      for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
        if (!file.endsWith('.tsx')) continue;
        const source = readFileSync(path.join(root, file), 'utf8');
        for (const [, one, two] of source.matchAll(
          /(?:shortcut="([^"]+)"|useShortcutKey\('([^']+)'\))/g,
        )) {
          const key = one ?? two ?? '';
          found.set(key, [...(found.get(key) ?? []), path.posix.join(folder, file)]);
        }
      }
    }
    expect(found).toEqual(allowed);
  });
});
