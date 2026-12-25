import { ReceiptEmail, renderEmail } from '@sp/emails';
import { createElement } from 'react';

import { receiptWithdrawal, withdrawalText } from './withdrawal-text';

/**
 * Renders a receipt from the built bundle and exits 1 if it cannot (CI runs it after the build). A
 * bundle that cannot render, or that does not find the legal text its receipts repeat, must fail
 * the build, not the first receipt in production.
 */
const company = { legalName: 'Render check AB', postalAddress: 'Storgatan 1, 111 22 Stockholm' };
const origin = 'https://streamerpay.example';
const words = withdrawalText({ ...company, contactEmail: 'check@streamerpay.example' });
const { html, text } = await renderEmail(
  createElement(ReceiptEmail, {
    company,
    order: {
      id: '00000000-0000-7000-8000-000000000000',
      game: 'Render check',
      capsuleUrl: null,
      paidAt: new Date(0),
      listPriceCents: 100n,
      code: null,
      taxCents: 0n,
      taxIncluded: false,
      totalCents: 100n,
    },
    libraryUrl: `${origin}/library`,
    withdrawal: receiptWithdrawal(words, origin, { mayWithdraw: true, agreed: true }),
  }),
);
if (!html.includes('Render check AB') || !text.includes('Storgatan 1')) {
  console.error('the bundle rendered an email without its footer');
  process.exit(1);
}
if (!text.includes('check@streamerpay.example')) {
  console.error('the bundle rendered a receipt without the right to withdraw');
  process.exit(1);
}
console.info('The worker bundle renders email.');
