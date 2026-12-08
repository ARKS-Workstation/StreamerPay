import { Familjen_Grotesk, JetBrains_Mono } from 'next/font/google';

/**
 * The two families (design 4.1, 12.2), downloaded at build time and served from our own domain,
 * so no visitor request goes to Google. Both are variable fonts: one file per style and subset.
 *
 * Every subset is declared, latin-ext included, each with its `unicode-range`, so a browser
 * fetches latin-ext only for a page that uses those characters (European names). `subsets` here
 * picks what is preloaded: latin only, so a page loads three font files (sans, sans italic, mono),
 * within the four of design 12.7.
 *
 * They are exposed as `--font-familjen` and `--font-jetbrains`, which the token stylesheet's
 * `--sp-font-sans` and `--sp-font-mono` read.
 */
export const sans = Familjen_Grotesk({
  subsets: ['latin'],
  style: ['normal', 'italic'],
  display: 'swap',
  variable: '--font-familjen',
});

export const mono = JetBrains_Mono({
  subsets: ['latin'],
  display: 'swap',
  variable: '--font-jetbrains',
});
