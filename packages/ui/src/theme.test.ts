import { describe, expect, it } from 'vitest';

import { DEFAULT_THEME, themeCookie, themeFromCookie } from './theme';

describe('the theme setting (design 12.3)', () => {
  it('reads dark, light or system, and falls back to dark', () => {
    expect(DEFAULT_THEME).toBe('dark');
    expect(themeFromCookie('light')).toBe('light');
    expect(themeFromCookie('system')).toBe('system');
    expect(themeFromCookie('dark')).toBe('dark');
    for (const junk of [undefined, '', 'LIGHT', 'light; x', 'neon']) {
      expect(themeFromCookie(junk)).toBe('dark');
    }
  });

  it('keeps the setting a year, on every path, secure over https', () => {
    expect(themeCookie('light', true)).toBe(
      'sp_theme=light; Path=/; Max-Age=31536000; SameSite=Lax; Secure',
    );
    expect(themeCookie('system', false)).toBe(
      'sp_theme=system; Path=/; Max-Age=31536000; SameSite=Lax',
    );
  });
});
