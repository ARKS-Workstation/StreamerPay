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
