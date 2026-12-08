import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { termSettings } from './term-settings';
import { terms, termsSchema } from './terms';

const PLAN = readFileSync(
  join(import.meta.dirname, '..', '..', '..', 'docs', 'build-plan.md'),
  'utf8',
);

/** `game.horror.x` and `game.x` both read as `game.*.x`. */
const normal = (key: string) =>
  key.startsWith('game.') ? `game.*.${key.split('.').at(-1) ?? ''}` : key;

describe('the Settings table (plan 2, 14.2)', () => {
  const rows = termSettings();

  it('shows every config key plan section 2 names, under its term ID', () => {
    const section = PLAN.slice(PLAN.indexOf('## 2. Terms'), PLAN.indexOf('## 3. '));
    const named = new Map<string, string>();
    for (const line of section.split('\n')) {
      const cells = line.split('|').map((c) => c.trim());
      const id = cells[1] ?? '';
      if (!/^T\d+$/.test(id)) continue;
      for (const m of (cells[4] ?? '').matchAll(/`([a-z_.]+)(?: = [^`]*)?`/g)) {
        named.set(normal(m[1] ?? ''), id);
      }
    }
    expect(named.size).toBeGreaterThan(20);
    const shown = new Map(rows.map((row) => [normal(row.key), row.id]));
    for (const [key, id] of named) {
      // T24 uses T22's refund window: it is shown on that row.
      const expected = id === 'T24' ? 'T22' : id;
      expect({ key, id: shown.get(key) }).toEqual({ key, id: expected });
    }
  });

  it('covers every value in terms.ts, for every game, with the value in force', () => {
    const keys = new Set(rows.map((row) => row.key));
    for (const key of Object.keys(termsSchema.shape)) {
      if (key === 'games') continue;
      expect({ key, shown: keys.has(key) }).toEqual({ key, shown: true });
      expect(rows.find((row) => row.key === key)?.value).toBe(terms[key as keyof typeof terms]);
    }
    for (const game of terms.games) {
      for (const field of ['list_price_cents', 'refund_window_days', 'refund_max_play_minutes']) {
        const row = rows.find((r) => r.key === `game.${game.slug}.${field}`);
        expect(row?.value).toBe(game[field as keyof typeof game]);
      }
      const price = rows.find((r) => r.key === `game.${game.slug}.list_price_cents`);
      expect(Boolean(price?.placeholder)).toBe(game.price_is_placeholder);
    }
  });
});
