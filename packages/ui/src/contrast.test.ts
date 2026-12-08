import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  accentHueDegrees,
  badgePanelOpacity,
  chipTint,
  gameAccentLimits,
  gameWashPeak,
  games,
  layers,
  themeColors,
  tintedMoneyStates,
  type ColorToken,
  type Hex,
  type ThemeName,
} from '../tokens';
import { composite, contrastRatio, hueDistance, toOklch, type Rgb } from './color';

/**
 * The contrast guardrail (design 2.4, 3.5, 12.7): every pair the brief checks, from the tokens,
 * composited as a browser renders them. Each must pass AA (4.5:1 for text, 3:1 for boundaries)
 * and give the ratio the brief publishes, to two decimals, so a token change cannot quietly
 * break AA or leave the brief out of date.
 */

const design = readFileSync(
  join(import.meta.dirname, '..', '..', '..', 'docs', 'design.md'),
  'utf8',
);
const TEXT = 4.5;
const BOUNDARY = 3;
const r2 = (n: number) => n.toFixed(2);
const ratio = (a: Hex | Rgb, b: Hex | Rgb) => r2(contrastRatio(a, b));
const dark = themeColors('dark');
const light = themeColors('light');
const themes: Record<ThemeName, Record<ColorToken, Hex>> = { dark, light };
const surfaces = ['bg', 'surface-1', 'surface-2', 'surface-3'] as const;

/** The brief's main table (2.4): label, then the ratio on bg and surfaces 1 to 3. */
const LABEL_TOKEN: Record<string, ColorToken> = {
  text: 'text',
  'text-2': 'text-2',
  'text-3': 'text-3',
  link: 'link',
  'info / pending': 'info',
  'success / cleared': 'success',
  'warning / held': 'warning',
  'danger / reversed': 'danger',
};

function publishedTextTable(): {
  theme: ThemeName;
  token: ColorToken;
  hex: string;
  ratios: string[];
}[] {
  const section = design.slice(
    design.indexOf('### 2.4 Contrast checks'),
    design.indexOf('Other pairs checked'),
  );
  const rows = [
    ...section.matchAll(/^\| (Dark|Light) \| ([a-z0-9 /-]+?) `(#[0-9A-F]{6})` \|(.+)\|$/gm),
  ];
  return rows.map((row) => {
    const cells = (row[4] ?? '').split('|').map((cell) => cell.trim());
    const token = LABEL_TOKEN[row[2] ?? ''];
    if (!token) throw new Error(`unknown row label ${row[2]}`);
    return {
      theme: row[1] === 'Dark' ? 'dark' : 'light',
      token,
      hex: row[3] ?? '',
      ratios: cells.slice(0, 4),
    };
  });
}

describe('contrast (design 2.4, 3.5, 12.7)', () => {
  it('every text token passes AA on every surface, as the published table says', () => {
    const rows = publishedTextTable();
    expect(rows).toHaveLength(16);
    for (const { theme, token, hex, ratios } of rows) {
      const colors = themes[theme];
      expect({ theme, token, hex: colors[token] }).toEqual({ theme, token, hex });
      const measured = surfaces.map((surface) => contrastRatio(colors[token], colors[surface]));
      expect({ theme, token, ratios: measured.map(r2) }).toEqual({ theme, token, ratios });
      for (const value of measured) expect(value).toBeGreaterThanOrEqual(TEXT);
    }
    // The money-state tokens share their colours with the semantic ones measured above.
    for (const theme of ['dark', 'light'] as const) {
      const c = themes[theme];
      expect([c['money-pending'], c['money-cleared'], c['money-in-payout']]).toEqual([
        c.info,
        c.success,
        c.success,
      ]);
      expect([c['money-held'], c['money-reversed'], c['money-reserved']]).toEqual([
        c.warning,
        c.danger,
        c['text-2'],
      ]);
    }
  });

  it('passes the other published pairs', () => {
    const pairs: [string, ThemeName, Hex | Rgb, Hex | Rgb, number, string][] = [];
    for (const theme of ['dark', 'light'] as const) {
      const c = themes[theme];
      for (const fill of ['accent', 'accent-hover', 'accent-press'] as const) {
        pairs.push([`on-accent on ${fill}`, theme, c['on-accent'], c[fill], TEXT, '']);
      }
      pairs.push(['danger button', theme, c['on-danger'], c['danger-fill'], TEXT, '']);
      pairs.push(['paid chip', theme, c['on-money-paid'], c['money-paid'], TEXT, '']);
      for (const surface of surfaces) {
        pairs.push([
          `reserved chip on ${surface}`,
          theme,
          c['money-reserved'],
          c[surface],
          TEXT,
          '',
        ]);
        pairs.push([
          `border-strong on ${surface}`,
          theme,
          c['border-strong'],
          c[surface],
          BOUNDARY,
          '',
        ]);
      }
      for (const surface of ['bg', 'surface-1'] as const) {
        pairs.push([`focus ring on ${surface}`, theme, c.focus, c[surface], BOUNDARY, '']);
      }
    }
    const published: Record<string, [string, string]> = {
      'on-accent on accent': ['13.19', '12.33'],
      'on-accent on accent-hover': ['14.46', '13.51'],
      'on-accent on accent-press': ['11.35', '10.61'],
      'danger button': ['6.99', '6.60'],
      'paid chip': ['16.68', '17.81'],
      'reserved chip on bg': ['8.71', '8.08'],
      'reserved chip on surface-1': ['8.14', '8.81'],
      'reserved chip on surface-2': ['7.48', '7.53'],
      'reserved chip on surface-3': ['6.61', '6.86'],
      'focus ring on bg': ['13.19', '16.33'],
      'focus ring on surface-1': ['12.33', '17.81'],
    };
    for (const [name, theme, fg, bg, min] of pairs) {
      const value = contrastRatio(fg, bg);
      expect({ name, theme, passes: value >= min }).toEqual({ name, theme, passes: true });
      const expected = published[name]?.[theme === 'dark' ? 0 : 1];
      if (expected)
        expect({ name, theme, ratio: r2(value) }).toEqual({ name, theme, ratio: expected });
    }
    // Border-strong: the published lowest over every surface.
    const lowest = (theme: ThemeName) =>
      r2(
        Math.min(
          ...surfaces.map((s) => contrastRatio(themes[theme]['border-strong'], themes[theme][s])),
        ),
      );
    expect([lowest('dark'), lowest('light')]).toEqual(['3.18', '3.27']);
    // The light primary button's edge against the page.
    expect(ratio(light['accent-edge'], light.bg)).toBe('6.64');
    // Twitch's own brand button (not our colour, but on our pages).
    expect(ratio('#FFFFFF', '#9146FF')).toBe('4.64');
  });

  it('keeps every state chip legible on its opaque fill, the same on every surface', () => {
    for (const [theme, published] of [
      ['dark', '5.36'],
      ['light', '5.25'],
    ] as const) {
      const c = themes[theme];
      const ratios = tintedMoneyStates.map((state) => ({
        state,
        value: contrastRatio(c[state], composite(c[state], chipTint, c['surface-1'])),
      }));
      for (const { value } of ratios) expect(value).toBeGreaterThanOrEqual(TEXT);
      const worst = ratios.reduce((a, b) => (b.value < a.value ? b : a));
      expect({ theme, state: worst.state, ratio: r2(worst.value) }).toEqual({
        theme,
        state: 'money-reversed',
        ratio: published,
      });
      // Why the fill is opaque: a translucent tint over surface-3 would fail (design 2.3).
      const overS3 = contrastRatio(
        c['money-reversed'],
        composite(c['money-reversed'], chipTint, c['surface-3']),
      );
      expect(overS3).toBeLessThan(TEXT);
      expect(r2(overS3)).toBe(theme === 'dark' ? '4.29' : '4.17');
    }
  });

  it('keeps decorative borders below 3:1 on purpose, never identifying a control alone', () => {
    expect(ratio(dark.border, dark.bg)).toBe('1.45');
    expect(ratio(light.border, light.bg)).toBe('1.32');
  });

  describe('game accents (3.2, 3.3, 3.5)', () => {
    const published = {
      horror: {
        dark: ['12.12', '11.33', '10.42'],
        light: ['5.91', '6.44', '5.51'],
        oklch: [
          [0.839, 0.101, 173],
          [0.473, 0.086, 174],
        ],
      },
      cozy: {
        dark: ['10.19', '9.53', '8.76'],
        light: ['6.39', '6.97', '5.96'],
        oklch: [
          [0.809, 0.125, 54],
          [0.476, 0.122, 52],
        ],
      },
      szr: {
        dark: ['9.96', '9.31', '8.56'],
        light: ['6.29', '6.86', '5.86'],
        oklch: [
          [0.787, 0.127, 235],
          [0.466, 0.11, 243],
        ],
      },
    } as const;

    it('reads as text on bg, surface-1 and surface-2, at the published ratios', () => {
      for (const [slug, accent] of Object.entries(games) as [
        keyof typeof games,
        (typeof games)[keyof typeof games],
      ][]) {
        for (const theme of ['dark', 'light'] as const) {
          const c = themes[theme];
          const measured = (['bg', 'surface-1', 'surface-2'] as const).map((s) =>
            contrastRatio(accent[theme], c[s]),
          );
          for (const value of measured) expect(value).toBeGreaterThanOrEqual(TEXT);
          expect({ slug, theme, ratios: measured.map(r2) }).toEqual({
            slug,
            theme,
            ratios: [...published[slug][theme]],
          });
        }
      }
    });

    it('stays inside the OKLCH limits and away from the platform accent', () => {
      for (const [slug, accent] of Object.entries(games) as [
        keyof typeof games,
        (typeof games)[keyof typeof games],
      ][]) {
        for (const [i, theme] of (['dark', 'light'] as const).entries()) {
          const { l, c, h } = toOklch(accent[theme]);
          const [pl, pc, ph] = published[slug].oklch[i] ?? [0, 0, 0];
          expect({ slug, theme, l: l.toFixed(3), c: c.toFixed(3), h: Math.round(h) }).toEqual({
            slug,
            theme,
            l: pl.toFixed(3),
            c: pc.toFixed(3),
            h: ph,
          });
          const limits = gameAccentLimits[theme];
          expect(l).toBeGreaterThanOrEqual(limits.lightness[0]);
          expect(l).toBeLessThanOrEqual(limits.lightness[1]);
          expect(c).toBeGreaterThanOrEqual(limits.chroma[0]);
          expect(c).toBeLessThanOrEqual(limits.chroma[1]);
          expect(hueDistance(h, accentHueDegrees)).toBeGreaterThanOrEqual(
            gameAccentLimits.minHueDistance,
          );
        }
      }
      // The platform accent's own hue is the one the brief measures against.
      expect(Math.round(toOklch(dark.accent).h)).toBe(accentHueDegrees);
    });

    it('keeps text and text-2 legible on the wash at its 12% peak', () => {
      const lowest = (theme: ThemeName, token: 'text' | 'text-2') =>
        Math.min(
          ...Object.values(games).map((g) =>
            contrastRatio(
              themes[theme][token],
              composite(g[theme], gameWashPeak, themes[theme].bg),
            ),
          ),
        );
      expect([lowest('dark', 'text'), lowest('dark', 'text-2')].map(r2)).toEqual(['13.16', '6.87']);
      expect([lowest('light', 'text'), lowest('light', 'text-2')].map(r2)).toEqual([
        '13.64',
        '6.74',
      ]);
    });
  });

  describe('overlay and in-game badge over unknown gameplay (2.4, 8.3, 8.4)', () => {
    // Worst-case gameplay behind the panel: white, yellow, red, grey and black.
    const gameplay: Hex[] = ['#FFFFFF', '#FFFF00', '#FF0000', '#808080', '#000000'];
    const panel = layers.dark.overlayPanel.color;
    const lowest = (alpha: number, token: 'text' | 'text-2' | 'accent') =>
      Math.min(
        ...gameplay.map((behind) => contrastRatio(dark[token], composite(panel, alpha, behind))),
      );

    it('keeps text, text-2 and the accent legible on the 92% overlay panel', () => {
      const alpha = layers.dark.overlayPanel.alpha;
      expect(alpha).toBe(0.92);
      expect(
        [lowest(alpha, 'text'), lowest(alpha, 'text-2'), lowest(alpha, 'accent')].map(r2),
      ).toEqual(['13.79', '7.20', '10.91']);
    });

    it('sets the badge floor at 80%, the lowest opacity where text-2 still passes', () => {
      expect(badgePanelOpacity.min).toBe(0.8);
      expect([lowest(0.8, 'text'), lowest(0.8, 'text-2'), lowest(0.8, 'accent')].map(r2)).toEqual([
        '9.11',
        '4.76',
        '7.21',
      ]);
      expect(lowest(badgePanelOpacity.min, 'text-2')).toBeGreaterThanOrEqual(TEXT);
      // At 70%, text-2 fails, which is why 70% is not allowed.
      expect([lowest(0.7, 'text'), lowest(0.7, 'text-2'), lowest(0.7, 'accent')].map(r2)).toEqual([
        '6.25',
        '3.27',
        '4.95',
      ]);
      expect(lowest(0.7, 'text-2')).toBeLessThan(TEXT);
    });
  });
});
