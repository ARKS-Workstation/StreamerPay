/**
 * The theme setting (design 12.3): Dark (the default), Light or System, kept in a cookie and read
 * on the server, so the first render already has the right `data-theme` on `<html>`. System needs
 * no script: the token stylesheet repeats the light theme under `prefers-color-scheme: light`.
 */
export const THEME_COOKIE = 'sp_theme';
export const THEMES = ['dark', 'light', 'system'] as const;
export type ThemeSetting = (typeof THEMES)[number];
export const DEFAULT_THEME: ThemeSetting = 'dark';

/** The setting a cookie value names, or the default for anything else. */
export function themeFromCookie(value: string | undefined): ThemeSetting {
  return (THEMES as readonly string[]).includes(value ?? '')
    ? (value as ThemeSetting)
    : DEFAULT_THEME;
}

/** The cookie that stores a setting for a year, for every path. */
export function themeCookie(theme: ThemeSetting, secure: boolean): string {
  return [
    `${THEME_COOKIE}=${theme}`,
    'Path=/',
    `Max-Age=${365 * 24 * 3600}`,
    'SameSite=Lax',
    ...(secure ? ['Secure'] : []),
  ].join('; ');
}
