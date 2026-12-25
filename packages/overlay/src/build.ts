import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { build, transform } from 'esbuild';

/** The overlay as the api serves it. */
export interface OverlayPage {
  /** The whole document, its script and styles in it. */
  html: string;
  /** Its Content-Security-Policy: what is in the document, and requests to our own api. */
  policy: string;
}

/**
 * What OBS has inside: Chromium 103 since OBS 28 (2022), and later ones since. What was new after
 * that, this page does without.
 */
const BROWSER = 'chrome103';

const file = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

/** The page's script: everything it needs and nothing else. */
async function script(): Promise<string> {
  const { outputFiles } = await build({
    entryPoints: [file('./page/main.ts')],
    bundle: true,
    minify: true,
    format: 'iife',
    target: BROWSER,
    legalComments: 'none',
    write: false,
  });
  return outputFiles[0]?.text.trim() ?? '';
}

/** What the dark theme's tokens stand for, from the stylesheet that every page of ours has. */
async function tokens(): Promise<ReadonlyMap<string, string>> {
  const css = await readFile(file('../../ui/tokens.css'), 'utf8');
  const found = new Map<string, string>();
  for (const [, body = ''] of css.matchAll(/^:root(?:,\n\[data-theme="dark"\])? \{([^}]*)\}/gm)) {
    for (const [, name = '', value = ''] of body.matchAll(/(--sp-[\w-]+):\s*([^;]+);/g)) {
      found.set(name, value);
    }
  }
  return found;
}

/** The Latin subsets of our two families, every weight in one file each (design 8.3). */
const FONTS = [
  { family: 'Familjen Grotesk', weights: '400 700', path: 'FamiljenGrotesk-latin.woff2' },
  { family: 'JetBrains Mono', weights: '100 800', path: 'JetBrainsMono-latin.woff2' },
];

/** The fonts as part of the document: there is no second request that could fail. */
async function fontFaces(): Promise<string> {
  const faces = FONTS.map(async ({ family, weights, path }) => {
    const data = await readFile(file(`../../ui/fonts/${path}`), 'base64');
    return (
      `@font-face{font-family:"${family}";font-weight:${weights};` +
      `src:url(data:font/woff2;base64,${data}) format("woff2")}`
    );
  });
  return (await Promise.all(faces)).join('');
}

/** The page's styles: tokens as what they stand for, and pixels as parts of the root's size. */
async function styles(): Promise<string> {
  const [css, known, faces] = await Promise.all([
    readFile(file('./page/overlay.css'), 'utf8'),
    tokens(),
    fontFaces(),
  ]);
  const plain = css
    .replace(/var\((--sp-[\w-]+)\)/g, (_, name: string) => {
      const value = known.get(name);
      if (!value) throw new Error(`overlay.css names a token that there is not: ${name}`);
      return value;
    })
    .replace(/(\d*\.?\d+)px/g, (_, pixels: string) => `${Number(pixels) / 16}rem`);
  const { code } = await transform(plain, { loader: 'css', minify: true, target: BROWSER });
  return faces + code.trim();
}

/** What a policy names an inline script or style by. */
const hash = (text: string): string =>
  `'sha256-${createHash('sha256').update(text).digest('base64')}'`;

/** Makes the page. It takes a moment, so the api does it once, at its build or its start. */
export async function buildOverlay(): Promise<OverlayPage> {
  const [js, css] = await Promise.all([script(), styles()]);
  return {
    html: [
      '<!doctype html>',
      '<html lang="en">',
      '<head>',
      '<meta charset="utf-8">',
      '<title>StreamerPay overlay</title>',
      '<meta name="robots" content="noindex">',
      '<meta name="referrer" content="no-referrer">',
      `<style>${css}</style>`,
      '</head>',
      `<body><script>${js}</script></body>`,
      '</html>',
      '',
    ].join('\n'),
    policy: [
      "default-src 'none'",
      `script-src ${hash(js)}`,
      `style-src ${hash(css)}`,
      'font-src data:',
      "connect-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join('; '),
  };
}
