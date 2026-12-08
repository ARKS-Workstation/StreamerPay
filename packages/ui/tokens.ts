/**
 * The design tokens: the single source of truth for colour, game accents, type, space, shape and
 * motion (docs/design.md, Appendix A and 12.1). `scripts/build-tokens.ts` generates `tokens.css`,
 * `tokens.email.ts` and `tokens.engine.json` from this file; edit here, never there.
 *
 * Colour values are 8-bit sRGB hex in upper case, as the brief writes them. A translucent layer is
 * its opaque colour plus an alpha.
 */

export type Hex = `#${string}`;
export type ThemeName = 'dark' | 'light';
export type GameSlug = 'horror' | 'cozy' | 'szr';

/** A colour over something else: the colour, and how much of it shows (0-1). */
export interface Translucent {
  color: Hex;
  alpha: number;
}

/** One colour token in both themes. `name` is the internal Nordic name, never shown in the UI. */
interface ThemedColor {
  dark: Hex;
  light: Hex;
  name?: { dark?: string; light?: string };
}

/** The colour groups in the order the stylesheet lists them (design 2.1-2.3). */
export const colorGroups = {
  Neutrals: {
    bg: { dark: '#0E1013', light: '#F6F5F2', name: { dark: 'Natt', light: 'Kalk' } },
    'surface-1': { dark: '#15181C', light: '#FFFFFF', name: { dark: 'Granit', light: 'Papper' } },
    'surface-2': { dark: '#1C2025', light: '#EFEDE8', name: { dark: 'Skiffer', light: 'Lin' } },
    'surface-3': { dark: '#252A30', light: '#E5E3DD', name: { dark: 'Berg', light: 'Sand' } },
    border: { dark: '#2B3138', light: '#DAD7D0', name: { dark: 'Is', light: 'Grus' } },
    'border-strong': {
      dark: '#6E7782',
      light: '#787C82',
      name: { dark: 'Gråsten', light: 'Gråsten' },
    },
    text: { dark: '#EEF0F2', light: '#15181C', name: { dark: 'Snö', light: 'Bläck' } },
    'text-2': { dark: '#A9B0B9', light: '#454B53', name: { dark: 'Dimma', light: 'Grafit' } },
    'text-3': { dark: '#8B939D', light: '#5A6068', name: { dark: 'Sten', light: 'Sten' } },
    'text-disabled': { dark: '#5B626B', light: '#9A9EA4' },
  },
  'Accent: Midnattssol': {
    accent: { dark: '#FFD23F', light: '#FFD23F' },
    'accent-hover': { dark: '#FFDE70', light: '#FFDE70' },
    'accent-press': { dark: '#F2C21F', light: '#F2C21F' },
    'on-accent': { dark: '#0E1013', light: '#15181C' },
    'accent-edge': { dark: '#FFD23F', light: '#6E5300' },
    link: { dark: '#FFD23F', light: '#6E5300' },
    focus: { dark: '#FFD23F', light: '#15181C' },
  },
  Semantic: {
    info: { dark: '#6FA8FF', light: '#1C56B0', name: { dark: 'Fjord' } },
    success: { dark: '#4CC38A', light: '#146640', name: { dark: 'Gran' } },
    warning: { dark: '#FF9A57', light: '#934205', name: { dark: 'Rönnbär' } },
    danger: { dark: '#FF6E6E', light: '#B02828', name: { dark: 'Lingon' } },
    'danger-fill': { dark: '#FF6E6E', light: '#B02828' },
    'on-danger': { dark: '#0E1013', light: '#FFFFFF' },
    live: { dark: '#FF6E6E', light: '#B02828' },
  },
  'Money states': {
    'money-pending': { dark: '#6FA8FF', light: '#1C56B0' },
    'money-reserved': { dark: '#A9B0B9', light: '#454B53' },
    'money-held': { dark: '#FF9A57', light: '#934205' },
    'money-cleared': { dark: '#4CC38A', light: '#146640' },
    'money-in-payout': { dark: '#4CC38A', light: '#146640' },
    'money-paid': { dark: '#EEF0F2', light: '#15181C' },
    'on-money-paid': { dark: '#0E1013', light: '#FFFFFF' },
    'money-reversed': { dark: '#FF6E6E', light: '#B02828' },
  },
} as const satisfies Record<string, Record<string, ThemedColor>>;

type Groups = typeof colorGroups;
export type ColorToken = { [G in keyof Groups]: keyof Groups[G] }[keyof Groups];

/** Every colour token by name, both themes. */
export const colors = Object.assign({}, ...Object.values(colorGroups)) as Record<
  ColorToken,
  ThemedColor
>;

/** The colours of one theme, resolved to hex. */
export function themeColors(theme: ThemeName): Record<ColorToken, Hex> {
  return Object.fromEntries(
    Object.entries(colors).map(([token, value]) => [token, value[theme]]),
  ) as Record<ColorToken, Hex>;
}

/**
 * How much of a money state's colour goes into its chip fill, mixed into surface-1 as an opaque
 * colour (design 2.3): `color-mix(in srgb, <state> 14%, var(--sp-surface-1))`.
 */
export const chipTint = 0.14;

/** The money states that get a tinted chip (Paid is solid, Reserved an outline). */
export const tintedMoneyStates = [
  'money-pending',
  'money-held',
  'money-cleared',
  'money-in-payout',
  'money-reversed',
] as const satisfies readonly ColorToken[];

/** Layers per theme (design 5.4, 8.3). The overlay always uses the dark tokens. */
export const layers = {
  dark: {
    scrim: { color: '#000000', alpha: 0.64 },
    shadowFloat: { y: 8, blur: 24, color: { color: '#000000', alpha: 0.4 } },
    overlayPanel: { color: '#0E1013', alpha: 0.92 },
    overlayBorder: { color: '#EEF0F2', alpha: 0.12 },
  },
  light: {
    scrim: { color: '#15181C', alpha: 0.4 },
    shadowFloat: { y: 8, blur: 24, color: { color: '#15181C', alpha: 0.12 } },
  },
} as const satisfies {
  dark: {
    scrim: Translucent;
    shadowFloat: { y: number; blur: number; color: Translucent };
    overlayPanel: Translucent;
    overlayBorder: Translucent;
  };
  light: { scrim: Translucent; shadowFloat: { y: number; blur: number; color: Translucent } };
};

/** The in-game badge panel's opacity (design 2.4, 8.4): 80% is the floor below which text fails. */
export const badgePanelOpacity = { min: 0.8, default: 0.9, max: 1 } as const;

/** Per-game accents (design 3.5), placeholders until the final key art. */
export const games = {
  horror: { dark: '#7FE0C4', light: '#0C6B58', name: 'Irrbloss' },
  cozy: { dark: '#FFAA70', light: '#904400', name: 'Hjortron' },
  szr: { dark: '#5CC6FF', light: '#075F92', name: 'Blixt' },
} as const satisfies Record<GameSlug, { dark: Hex; light: Hex; name: string }>;

/** The game wash's peak: the game colour at 12% over the page (design 3.3). */
export const gameWashPeak = 0.12;

/** The platform accent's OKLCH hue; a game accent keeps at least 30° from it (design 3.2). */
export const accentHueDegrees = 91;

/** The OKLCH limits a game accent is clamped to (design 3.2). */
export const gameAccentLimits = {
  dark: { lightness: [0.75, 0.88], chroma: [0.06, 0.16] },
  light: { lightness: [0.42, 0.52], chroma: [0.06, 0.14] },
  minHueDistance: 30,
} as const;

/** Font stacks (design 4.1). next/font sets `--font-familjen` and `--font-jetbrains`. */
export const fonts = {
  sans: {
    family: 'Familjen Grotesk',
    variable: '--font-familjen',
    fallback: [
      'ui-sans-serif',
      'system-ui',
      '-apple-system',
      '"Segoe UI"',
      'Roboto',
      'Helvetica',
      'Arial',
      'sans-serif',
    ],
  },
  mono: {
    family: 'JetBrains Mono',
    variable: '--font-jetbrains',
    fallback: [
      'ui-monospace',
      'SFMono-Regular',
      'Menlo',
      'Consolas',
      '"Liberation Mono"',
      'monospace',
    ],
  },
} as const;

interface TypeStyle {
  font: 'sans' | 'mono';
  /** px at desktop sizes, and below the `md` breakpoint. */
  size: number;
  lineHeight: number;
  mobileSize: number;
  mobileLineHeight: number;
  weight: 400 | 500 | 600 | 700;
  /** em. */
  tracking: number;
  uppercase?: true;
}

/** The type scale (design 4.2). */
export const typeScale = {
  'display-xl': {
    font: 'sans',
    size: 64,
    lineHeight: 68,
    mobileSize: 40,
    mobileLineHeight: 44,
    weight: 700,
    tracking: -0.02,
  },
  display: {
    font: 'sans',
    size: 48,
    lineHeight: 52,
    mobileSize: 34,
    mobileLineHeight: 38,
    weight: 700,
    tracking: -0.02,
  },
  h1: {
    font: 'sans',
    size: 36,
    lineHeight: 42,
    mobileSize: 28,
    mobileLineHeight: 34,
    weight: 600,
    tracking: -0.015,
  },
  h2: {
    font: 'sans',
    size: 28,
    lineHeight: 34,
    mobileSize: 24,
    mobileLineHeight: 30,
    weight: 600,
    tracking: -0.01,
  },
  h3: {
    font: 'sans',
    size: 22,
    lineHeight: 28,
    mobileSize: 20,
    mobileLineHeight: 26,
    weight: 600,
    tracking: -0.005,
  },
  h4: {
    font: 'sans',
    size: 18,
    lineHeight: 24,
    mobileSize: 18,
    mobileLineHeight: 24,
    weight: 600,
    tracking: 0,
  },
  'body-lg': {
    font: 'sans',
    size: 18,
    lineHeight: 28,
    mobileSize: 17,
    mobileLineHeight: 26,
    weight: 400,
    tracking: 0,
  },
  body: {
    font: 'sans',
    size: 16,
    lineHeight: 24,
    mobileSize: 16,
    mobileLineHeight: 24,
    weight: 400,
    tracking: 0,
  },
  'body-sm': {
    font: 'sans',
    size: 14,
    lineHeight: 20,
    mobileSize: 14,
    mobileLineHeight: 20,
    weight: 400,
    tracking: 0,
  },
  label: {
    font: 'sans',
    size: 14,
    lineHeight: 20,
    mobileSize: 14,
    mobileLineHeight: 20,
    weight: 500,
    tracking: 0.01,
  },
  eyebrow: {
    font: 'sans',
    size: 12,
    lineHeight: 16,
    mobileSize: 12,
    mobileLineHeight: 16,
    weight: 600,
    tracking: 0.08,
    uppercase: true,
  },
  'mono-display': {
    font: 'mono',
    size: 56,
    lineHeight: 60,
    mobileSize: 40,
    mobileLineHeight: 44,
    weight: 500,
    tracking: -0.02,
  },
  'mono-xl': {
    font: 'mono',
    size: 32,
    lineHeight: 40,
    mobileSize: 28,
    mobileLineHeight: 36,
    weight: 500,
    tracking: 0,
  },
  'mono-lg': {
    font: 'mono',
    size: 20,
    lineHeight: 28,
    mobileSize: 20,
    mobileLineHeight: 28,
    weight: 500,
    tracking: 0,
  },
  mono: {
    font: 'mono',
    size: 16,
    lineHeight: 24,
    mobileSize: 16,
    mobileLineHeight: 24,
    weight: 400,
    tracking: 0,
  },
  'mono-sm': {
    font: 'mono',
    size: 14,
    lineHeight: 20,
    mobileSize: 14,
    mobileLineHeight: 20,
    weight: 400,
    tracking: 0,
  },
} as const satisfies Record<string, TypeStyle>;

/** Spacing on the 4/8 grid, px (design 5.1). */
export const space = [4, 8, 12, 16, 24, 32, 48, 64, 96, 128] as const;

/** Corner radii, px (design 5.3). */
export const radius = { sm: 4, md: 8, lg: 12, pill: 999 } as const;

/** Control heights, px (design 5.2). */
export const control = { sm: 32, md: 40, lg: 48 } as const;

/** Minimum touch target on coarse pointers, px (design 5.2). */
export const touchTarget = 44;

/** Breakpoints, px: each applies from this width up (design 5.2). */
export const breakpoints = { md: 768, lg: 1024, xl: 1280 } as const;

/** Stacking layers (Appendix A). */
export const zIndex = { sticky: 10, menu: 20, toast: 40, dialog: 50 } as const;

/** Durations, ms (design 6.1). */
export const duration = { xs: 80, s: 160, m: 240, l: 400, xl: 800, shimmer: 1400 } as const;

/** How long a state holds before it moves on, ms (design 6.1). */
export const hold = { copied: 1500, toast: 5000, milestone: 6000, alert: 6000 } as const;

/** Easing curves as cubic-bezier control points (design 6.1). */
export const easing = {
  standard: [0.2, 0, 0, 1],
  out: [0.16, 1, 0.3, 1],
  in: [0.7, 0, 0.84, 0],
  snap: [0.34, 1.56, 0.64, 1],
} as const satisfies Record<string, readonly [number, number, number, number]>;

/** Travel distances, px; 0 under reduced motion (design 6.1, 6.4). */
export const move = [2, 4, 8, 12, 24] as const;

/** Scales; 1 under reduced motion (design 6.1, 6.4). */
export const scale = { press: 0.97, enter: 0.98, milestone: 0.96, check: 0.6 } as const;

/** The focus ring: a 2px gap in the page colour, then 2px of the focus colour (Appendix A). */
export const focusRing = { gap: 2, width: 2 } as const;

/** The size the overlay, badge and SDK screens are specified at (design 8.3, 8.4). */
export const engineReference = { width: 1920, height: 1080 } as const;
