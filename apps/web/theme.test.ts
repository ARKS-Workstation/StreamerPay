import { beforeAll, describe, expect, it, vi } from 'vitest';

import { POST } from './app/settings/theme/route';
import { sameSitePath } from './lib/paths';
import { contentSecurityPolicy } from './lib/security-headers';

const ORIGIN = 'http://localhost:3000';
const form = (body: string, type = 'application/x-www-form-urlencoded') =>
  new Request(`${ORIGIN}/settings/theme`, {
    method: 'POST',
    headers: { 'content-type': type },
    body,
  });

describe('the theme setting endpoint (design 12.3)', () => {
  beforeAll(() => {
    // Development: PUBLIC_ORIGIN falls back to http://localhost:3000, so the cookie is not Secure.
    vi.stubEnv('APP_ENV', 'development');
    vi.stubEnv('PUBLIC_ORIGIN', '');
  });

  it('stores the setting and goes back to the page it came from', async () => {
    const response = await POST(form('theme=light&returnTo=%2Fdev%2Fdesign'));
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/dev/design');
    expect(response.headers.get('set-cookie')).toBe(
      'sp_theme=light; Path=/; Max-Age=31536000; SameSite=Lax',
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('refuses a setting it does not know, and anything but a small form', async () => {
    expect((await POST(form('theme=neon'))).status).toBe(400);
    expect((await POST(form('theme=light', 'application/json'))).status).toBe(415);
    expect((await POST(form(`theme=light&pad=${'x'.repeat(2000)}`))).status).toBe(413);
  });

  it('never sends anyone to another site', async () => {
    for (const target of ['https://evil.example/', '//evil.example', '/\\evil.example', ' /x']) {
      const response = await POST(form(`theme=dark&returnTo=${encodeURIComponent(target)}`));
      expect(response.headers.get('location')).toBe('/');
    }
    expect(sameSitePath('/c/maya?x=1')).toBe('/c/maya?x=1');
    expect(sameSitePath(null)).toBe('/');
    expect(sameSitePath('/a b')).toBe('/');
  });
});

describe('the content security policy for styles', () => {
  it('allows only nonce styles in production, and inline styles in development without a nonce', () => {
    expect(contentSecurityPolicy('abc', false)).toContain("style-src 'self' 'nonce-abc'");
    const dev = contentSecurityPolicy('abc', true);
    expect(dev).toContain("style-src 'self' 'unsafe-inline'");
    expect(dev).not.toMatch(/style-src[^;]*nonce/);
  });
});
