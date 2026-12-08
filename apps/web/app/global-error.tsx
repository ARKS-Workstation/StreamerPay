'use client';

import '@sp/ui/tokens.css';
import '@sp/ui/typography.css';
import '@sp/ui/motion.css';
import '@sp/ui/base.css';

import { ServerErrorState } from '../chrome/server-error-state';
import { mono, sans } from './fonts';

/**
 * The root layout itself failed: this replaces it, so it brings its own document, stylesheets and
 * fonts (Next.js). It cannot read the theme cookie, so it follows the OS ("system", design 12.3).
 */
export default function GlobalError({ retry }: { retry: () => void }) {
  return (
    <html lang="en" data-theme="system" className={`${sans.variable} ${mono.variable}`}>
      <body>
        <title>Something broke on our side | StreamerPay</title>
        <main>
          <ServerErrorState retry={retry} />
        </main>
      </body>
    </html>
  );
}
