import { BaseLayout, renderEmail } from '@sp/emails';
import { createElement } from 'react';

/**
 * Renders an email from the built bundle and exits 1 if it cannot (CI runs it after the build).
 * The worker sends founder alerts and later receipts, so a bundle that cannot render must fail
 * the build, not the first alert in production.
 */
const { html, text } = await renderEmail(
  createElement(BaseLayout, {
    company: { legalName: 'Render check AB', postalAddress: 'Storgatan 1, 111 22 Stockholm' },
    subject: 'Render check',
    preheader: 'Render check',
    children: 'Render check',
  }),
);
if (!html.includes('Render check AB') || !text.includes('Storgatan 1')) {
  console.error('the bundle rendered an email without its footer');
  process.exit(1);
}
console.info('The worker bundle renders email.');
