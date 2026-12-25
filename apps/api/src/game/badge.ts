import { BADGE_POLL_SECONDS } from '@sp/config';
import { badgeEvents, creatorBadge } from '@sp/db';
import { BADGE_DISCLOSURE } from '@sp/domain';

import type { GameApi } from './scope';

export interface BadgeOptions {
  /** Where the site is, such as `https://streamerpay.example`. */
  publicOrigin: string;
}

/** The word before the code. */
const LABEL = 'Code';

/** The badge of a creator copy (plan 8.2, 9.6). Nothing here knows a price or a buyer (AT-37). */
export function badgeOperations({ publicOrigin }: BadgeOptions) {
  const site = new URL(publicOrigin).host;
  return (api: GameApi): void => {
    api.on('getCreatorBadge', {
      handle: async ({ db, licence }) => {
        const badge = await creatorBadge(db, licence.entitlementId);
        const { code, corner, size, opacity } = badge;
        return {
          // Without a code there is nothing to show.
          enabled: badge.enabled && code !== null,
          text: code === null ? site : `${LABEL} ${code} - ${site}`,
          label: LABEL,
          code,
          site,
          tag: BADGE_DISCLOSURE,
          position: corner,
          size,
          opacity,
          sale_flash: badge.saleFlash,
        };
      },
    });

    api.on('getCreatorBadgeEvents', {
      handle: async ({ db, licence, query, request }) => {
        const { switches } = request.server;
        if (!switches) throw new Error('the badge needs the kill switches: give buildServer them');
        // What comes in while alerts are paused never flashes, not even afterwards.
        const paused = await switches.isPaused('overlay_alerts');
        const { last, events } = await badgeEvents(
          db,
          licence.entitlementId,
          paused ? null : numberOf(query.since),
        );
        return {
          cursor: cursorOf(last),
          interval: BADGE_POLL_SECONDS,
          events: events.map(({ number, game, occurredAt, isTest }) => ({
            id: cursorOf(number),
            game,
            occurred_at: occurredAt.toISOString(),
            test: isTest,
          })),
        };
      },
    });
  };
}

const cursorOf = (number: number): string => `c${number}`;

/** The number behind a cursor; null for none, and for one that we never gave. */
const numberOf = (cursor: string | undefined): number | null => {
  const [, digits] = /^c(\d+)$/.exec(cursor ?? '') ?? [];
  return digits === undefined ? null : Number(digits);
};
