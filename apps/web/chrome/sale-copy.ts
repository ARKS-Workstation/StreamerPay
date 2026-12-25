import type { AttributionReason, FraudKind, SaleView } from '@sp/db';

/** Words for a streamer's sales in the console (plan 13; Creator Terms 8 and 27). For founders alone. */

export const SALE_VIEW_NAMES: Readonly<Record<SaleView, string>> = {
  credited: 'Credited',
  held: 'On hold',
  nobody: 'Not credited',
};

/** Why an order earns its streamer nothing: the signs that it is their own, or what a founder found. */
export const NO_SALE_WORDS: Readonly<Record<AttributionReason | FraudKind, string>> = {
  account: 'their own account',
  card: 'a card that they paid with',
  device: 'a device that opened their dashboard',
  ip: 'a network that opened their dashboard',
  payout_name: 'their payout name is on the payment',
  founder: 'found by a founder',
  stolen_card: 'stolen card',
  software: 'made by software',
  paid_buyer: 'paid buyer',
};

/** What a founder can find a sale to be, by what is sent. */
export const TAKEN_FOR = [
  { value: 'stolen_card', label: 'Paid with a stolen card' },
  { value: 'software', label: 'Made by software' },
  { value: 'paid_buyer', label: 'The buyer was paid, or got the money back from somebody' },
  { value: 'own_purchase', label: 'The streamer bought it themselves' },
] as const;

export type TakenFor = (typeof TAKEN_FOR)[number]['value'];
