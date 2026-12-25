import { WITHDRAWAL_COUNTRIES } from '@sp/config';
import { declinedMail, orderMail, refundMail, type OrderMail } from '@sp/db';
import { BUYER_TERMS_PATH, LIBRARY_PATH } from '@sp/domain';
import {
  ReceiptEmail,
  receiptSubject,
  RefundDeclinedEmail,
  refundDeclinedSubject,
  RefundEmail,
  RefundFailedEmail,
  refundFailedSubject,
  refundSubject,
  renderEmail,
} from '@sp/emails';
import { createElement } from 'react';

import { RenderRefused, type MessageTemplate } from './messages';
import { receiptWithdrawal, type WithdrawalText } from './withdrawal-text';

/** What the emails about an order need besides the order itself. */
export interface OrderMailSettings {
  /** Where the games' pictures are (`ASSETS_ORIGIN`); null shows none. */
  assetsOrigin: string | null;
  withdrawal: WithdrawalText;
}

const pictureOf = (assetsOrigin: string | null, { capsule }: Pick<OrderMail, 'capsule'>) =>
  assetsOrigin && capsule ? `${assetsOrigin}/${capsule.file}` : null;

/**
 * The receipt (plan 6.5, design 10.2): what the buyer paid, line by line as the order keeps it, and
 * for a buyer in the EU or the UK what the law wants them to have in writing.
 */
export const receiptTemplate = ({
  assetsOrigin,
  withdrawal,
}: OrderMailSettings): MessageTemplate => ({
  kind: 'receipt',
  render: async (message, { sql, company, origin }) => {
    const order = await orderMail(sql, message.id);
    if (!order) throw new RenderRefused('it is about no paid order');
    const { priceCents, taxCents, totalCents } = order;
    // Tax is added to the price or is inside it (O6). Lines that do not add up help nobody.
    const taxIncluded = totalCents === priceCents && taxCents > 0n;
    if (!taxIncluded && totalCents !== priceCents + taxCents) {
      throw new RenderRefused(`order ${order.id} was not paid at its price with its tax`);
    }
    const email = createElement(ReceiptEmail, {
      company,
      origin,
      order: {
        ...order,
        taxIncluded,
        capsuleUrl: pictureOf(assetsOrigin, order),
      },
      libraryUrl: `${origin}${LIBRARY_PATH}`,
      withdrawal: receiptWithdrawal(withdrawal, origin, {
        mayWithdraw: order.taxCountry !== null && WITHDRAWAL_COUNTRIES.has(order.taxCountry),
        agreed: order.withdrawalConsentAt !== null,
      }),
    });
    return { subject: receiptSubject(order), ...(await renderEmail(email)) };
  },
});

/** The confirmation of a refund (Refund Policy 9.7, design 10.2): what goes back to the card, and why. */
export const refundTemplate = ({ assetsOrigin }: OrderMailSettings): MessageTemplate => ({
  kind: 'receipt',
  render: async (message, { sql, company, origin }) => {
    const refund = await refundMail(sql, message.id);
    if (!refund) throw new RenderRefused('it is about no refund');
    // The bank sent it back before the email went, which another one tells of.
    if (refund.status !== 'arrived') return null;
    const email = createElement(RefundEmail, {
      company,
      origin,
      refund: { ...refund, capsuleUrl: pictureOf(assetsOrigin, refund) },
      libraryUrl: `${origin}${LIBRARY_PATH}`,
    });
    return { subject: refundSubject(refund), ...(await renderEmail(email)) };
  },
});

/** The buyer's bank sent their refund back (Refund Policy 9.6): how do we pay them now? */
export const refundFailedTemplate = ({ assetsOrigin }: OrderMailSettings): MessageTemplate => ({
  kind: 'receipt',
  render: async (message, { sql, company, origin }) => {
    const refund = await refundMail(sql, message.id);
    if (refund?.status !== 'sent_back') {
      throw new RenderRefused('it is about no refund that came back');
    }
    const email = createElement(RefundFailedEmail, {
      company,
      origin,
      refund: { ...refund, capsuleUrl: pictureOf(assetsOrigin, refund) },
      libraryUrl: `${origin}${LIBRARY_PATH}`,
    });
    return { subject: refundFailedSubject(refund), ...(await renderEmail(email)) };
  },
});

/** The answer to a refund request that a founder declined, with the reason (Refund Policy 8.7, 8.8). */
export const refundDeclinedTemplate = ({ assetsOrigin }: OrderMailSettings): MessageTemplate => ({
  kind: 'receipt',
  render: async (message, { sql, company, origin }) => {
    const refund = await declinedMail(sql, message.id);
    if (!refund) throw new RenderRefused('it is about no request that was declined');
    const email = createElement(RefundDeclinedEmail, {
      company,
      origin,
      refund: { ...refund, capsuleUrl: pictureOf(assetsOrigin, refund) },
      libraryUrl: `${origin}${LIBRARY_PATH}`,
      rightsUrl: `${origin}${BUYER_TERMS_PATH}#s23`,
    });
    return { subject: refundDeclinedSubject(refund), ...(await renderEmail(email)) };
  },
});
