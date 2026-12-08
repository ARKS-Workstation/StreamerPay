import type { Hex } from '../tokens';

/** An 8-bit sRGB colour. */
export type Rgb = readonly [number, number, number];

export function hexToRgb(hex: Hex | string): Rgb {
  const match = /^#([0-9A-Fa-f]{2})([0-9A-Fa-f]{2})([0-9A-Fa-f]{2})$/.exec(hex);
  if (!match) throw new Error(`not a #RRGGBB colour: ${hex}`);
  return [parseInt(match[1] ?? '', 16), parseInt(match[2] ?? '', 16), parseInt(match[3] ?? '', 16)];
}

export function rgbToHex(rgb: Rgb): Hex {
  return `#${rgb
    .map((c) => c.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase()}`;
}

const rgbOf = (color: Hex | Rgb): Rgb => (typeof color === 'string' ? hexToRgb(color) : color);

const linear = (channel: number): number => {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};

/** WCAG 2.x relative luminance. */
export function relativeLuminance(color: Hex | Rgb): number {
  const [r, g, b] = rgbOf(color);
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

/** WCAG 2.x contrast ratio, from 1 to 21. */
export function contrastRatio(a: Hex | Rgb, b: Hex | Rgb): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/**
 * `top` at `alpha` over an opaque `bottom`, mixed in sRGB and rounded to 8-bit channels, as a
 * browser renders it (design 2.4). Also what `color-mix(in srgb, top <alpha>, bottom)` gives.
 */
export function composite(top: Hex | Rgb, alpha: number, bottom: Hex | Rgb): Rgb {
  const t = rgbOf(top);
  const b = rgbOf(bottom);
  return [0, 1, 2].map((i) => Math.round((t[i] ?? 0) * alpha + (b[i] ?? 0) * (1 - alpha))) as [
    number,
    number,
    number,
  ];
}

/** A colour as 0-1 sRGB floats, for the engines, rounded to 4 decimals. */
export function toFloats(color: Hex | Rgb, alpha = 1): [number, number, number, number] {
  const round = (n: number) => Math.round(n * 10_000) / 10_000;
  const [r, g, b] = rgbOf(color);
  return [round(r / 255), round(g / 255), round(b / 255), round(alpha)];
}

/** OKLCH (lightness 0-1, chroma, hue in degrees), from Björn Ottosson's OKLab matrices. */
export function toOklch(color: Hex | Rgb): { l: number; c: number; h: number } {
  const [r, g, b] = rgbOf(color).map(linear) as [number, number, number];
  const lms = [
    0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b,
    0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b,
    0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b,
  ].map(Math.cbrt) as [number, number, number];
  const [l, m, s] = lms;
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const hue = (Math.atan2(B, A) * 180) / Math.PI;
  return { l: L, c: Math.hypot(A, B), h: hue < 0 ? hue + 360 : hue };
}

/** The smaller angle between two hues, in degrees. */
export function hueDistance(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}
