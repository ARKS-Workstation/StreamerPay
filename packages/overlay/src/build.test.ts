import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';

import { beforeAll, describe, expect, it } from 'vitest';

import { buildOverlay, type OverlayPage } from './build';

/** The overlay's document (design 8.3, 12.6): small, by itself, and closed to everybody else. */
describe("the overlay's page", () => {
  let page: OverlayPage;
  let script: string;
  let style: string;
  beforeAll(async () => {
    page = await buildOverlay();
    [, script = ''] = /<script>([^]*)<\/script>/.exec(page.html) ?? [];
    [, style = ''] = /<style>([^]*)<\/style>/.exec(page.html) ?? [];
  });

  it('has less than 15 KB of script, gzipped', () => {
    expect(script.length).toBeGreaterThan(500);
    expect(gzipSync(script).length).toBeLessThan(15 * 1024);
  });

  it('is one document that loads nothing, from us or from anybody else', () => {
    expect(page.html.match(/<(script|style|link|img|iframe)\b/g)).toEqual(['<style', '<script']);
    // The tags of the head: no search engine, and no referrer.
    expect(page.html).toContain('<meta name="robots" content="noindex">');
    expect(page.html).toContain('<meta name="referrer" content="no-referrer">');
    expect(page.html.replace(style, '').replace(script, '')).not.toMatch(/https?:/);
    expect(`${script}${style}`).not.toMatch(/https?:|\/\/[a-z]+\.[a-z]/i);
  });

  it('lets its own script and styles run and no other, and asks nobody but us', () => {
    const hash = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
    expect(page.policy.split('; ')).toEqual([
      "default-src 'none'",
      `script-src ${hash(script)}`,
      `style-src ${hash(style)}`,
      'font-src data:',
      "connect-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ]);
  });

  it('is the same whenever it is made', async () => {
    expect(await buildOverlay()).toEqual(page);
  });
});
