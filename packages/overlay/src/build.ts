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

async function styles(): Promise<string> {
  const css = await readFile(file('./page/overlay.css'), 'utf8');
  const { code } = await transform(css, { loader: 'css', minify: true, target: BROWSER });
  return code.trim();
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
