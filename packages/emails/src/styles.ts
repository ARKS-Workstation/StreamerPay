import { emailColors } from '@sp/ui/tokens.email';
import type { CSSProperties } from 'react';

/**
 * The email look (design 10.1) as inline styles: email clients mostly ignore CSS variables and
 * many drop `<style>` blocks, so every colour is a resolved value from `tokens.email.ts` (12.1),
 * light by default. The `<style>` block in the head (`headCss`) swaps to the dark values where a
 * client honours `prefers-color-scheme`, and makes the button full width on a phone.
 */
export const light = emailColors.light;
export const dark = emailColors.dark;

/** Familjen Grotesk where the client loads it, then the system sans (design 10.1). */
export const SANS = "'Familjen Grotesk', -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif";
/** Numbers and codes. */
export const MONO = "'JetBrains Mono', SFMono-Regular, Menlo, Consolas, monospace";

/** The font files the web app serves for email clients that load web fonts (`/email-fonts`). */
export const EMAIL_FONT_FILES = {
  sans400: 'FamiljenGrotesk-400.ttf',
  sans600: 'FamiljenGrotesk-600.ttf',
  mono500: 'JetBrainsMono-500.ttf',
} as const;

export const emailFontUrl = (origin: string, file: string): string =>
  `${origin.replace(/\/+$/, '')}/email-fonts/${file}`;

/** Type (design 10.1): h1 24/32 600, body 16/24, small 14/20, footer 14/20. Nothing smaller. */
export const type = {
  h1: { fontSize: '24px', lineHeight: '32px', fontWeight: 600 },
  body: { fontSize: '16px', lineHeight: '24px', fontWeight: 400 },
  small: { fontSize: '14px', lineHeight: '20px', fontWeight: 400 },
} as const satisfies Record<string, CSSProperties>;

/** Class names the head's dark block and phone block target (every one has its inline light look). */
export const cls = {
  outer: 'sp-outer',
  card: 'sp-card',
  text: 'sp-text',
  text2: 'sp-text-2',
  footer: 'sp-footer',
  link: 'sp-link',
  surface2: 'sp-surface-2',
  rule: 'sp-rule',
  wordmark: 'sp-wordmark',
  button: 'sp-button',
  framed: 'sp-framed',
  beneath: 'sp-beneath',
} as const;

/**
 * The head's `<style>`: the dark theme where the client honours it (Apple Mail and some others;
 * Gmail and Outlook may invert colours their own way, which these values survive: no pure black
 * or white), the phone layout, and the mono face (declared here, not with React Email's `<Font>`,
 * which also sets every element's family).
 */
export function headCss(origin: string | undefined): string {
  const mono = origin
    ? `@font-face { font-family: 'JetBrains Mono'; font-style: normal; font-weight: 500; src: url(${emailFontUrl(origin, EMAIL_FONT_FILES.mono500)}) format('truetype'); }`
    : '';
  return `
${mono}
:root { color-scheme: light dark; supported-color-schemes: light dark; }
@media (prefers-color-scheme: dark) {
  .${cls.outer} { background-color: ${dark.bg} !important; }
  .${cls.card} { background-color: ${dark['surface-1']} !important; border-color: ${dark.border} !important; }
  .${cls.text} { color: ${dark.text} !important; }
  .${cls.text2} { color: ${dark['text-2']} !important; }
  .${cls.footer} { color: ${dark['text-3']} !important; }
  .${cls.link} { color: ${dark.link} !important; }
  .${cls.surface2} { background-color: ${dark['surface-2']} !important; color: ${dark.text} !important; }
  .${cls.rule} { border-color: ${dark.border} !important; }
  .${cls.wordmark} { color: ${dark.text} !important; }
}
@media only screen and (max-width: 600px) {
  .${cls.card} { padding: 24px !important; border-radius: 0 !important; border-left-width: 0 !important; border-right-width: 0 !important; }
  .${cls.button} { display: block !important; width: 100% !important; box-sizing: border-box !important; text-align: center !important; }
}
`;
}

/** On a phone, a card with a picture at its top (`above` in the base layout) has no padding of its own. */
export const FRAMED_CSS = `
@media only screen and (max-width: 600px) {
  .${cls.framed} { padding: 0 !important; }
  .${cls.framed} img { border-radius: 0 !important; }
  .${cls.beneath} { padding: 24px !important; }
}
`;
