import { LIBRARY_PATH } from '@sp/domain/links';

/** The devices that somebody's games are on (design 7.3 Manage devices); of one game, its part. */
export const devicesPath = (slug?: string): string =>
  `${LIBRARY_PATH}/devices${slug ? `#${slug}` : ''}`;

/** Where the library asks about a refund (plan 6.6, `lib/refunds.ts`). */
export const REFUND_PATHS = {
  /** Asks for one, and gets the answer of our rules. */
  ask: `${LIBRARY_PATH}/refunds`,
  /** Takes it. */
  confirm: `${LIBRARY_PATH}/refunds/confirm`,
  /** Tells a person what is wrong. */
  tell: `${LIBRARY_PATH}/refunds/tell`,
} as const;

/** The most that somebody can write about what is wrong. */
export const REFUND_MESSAGE_MAX = 5_000;

/**
 * What the library says of a refund that the bank sent back to us. Nobody was asked by email whose card
 * a card network had called stolen: whoever paid with it may not be its owner.
 */
export const sentBackText = (emailed: boolean): string =>
  `Your bank sent the refund back to us. ${
    emailed
      ? 'We’ve emailed you to ask how else we can pay you.'
      : 'If it was your own card, write to us, and we’ll find another way to pay you.'
  }`;
