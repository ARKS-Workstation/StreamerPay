import { BADGE_OPACITY, BADGE_POLL_SECONDS } from '@sp/config';
import { Type, type Static } from 'typebox';

import { GameId, nullable, strings, Timestamp } from './schema';

/**
 * The in-game badge (plan 9.6, P15; design 8.4). These shapes have no field for a price, a country,
 * a buyer or earnings, and must never get one (AT-37).
 */

export const BadgeCorner = strings(['top_left', 'top_right', 'bottom_left', 'bottom_right'], {
  title: 'BadgeCorner',
  description: 'A corner of the screen.',
});
export type BadgeCorner = Static<typeof BadgeCorner>;

export const BadgeSettings = Type.Object(
  {
    enabled: Type.Boolean({ description: 'False: do not show the badge.' }),
    text: Type.String({
      minLength: 1,
      maxLength: 200,
      description:
        'The whole line, such as `Code MAYA - streamerpay.example`, for a badge that shows one ' +
        'piece of text. Never build it in the game: it may change.',
    }),
    label: Type.String({ minLength: 1, maxLength: 40, description: 'The word before the code.' }),
    code: Type.String({ pattern: '^[A-Z0-9_]{3,20}$', description: "The streamer's code." }),
    site: Type.String({
      minLength: 1,
      maxLength: 100,
      description: 'The site where the code works.',
    }),
    tag: Type.Literal('AFFILIATE', {
      description: 'Shown whenever the badge is: it tells viewers that the streamer earns from it.',
    }),
    position: nullable(BadgeCorner),
    size: strings(['S', 'M', 'L'], {
      description: 'S, M or L: 32, 40 or 52 pixels high at 1080p.',
    }),
    opacity: Type.Integer({
      minimum: BADGE_OPACITY.min,
      maximum: BADGE_OPACITY.max,
      description: 'The opacity of the panel in percent. The text is always fully opaque.',
    }),
    sale_flash: Type.Boolean({
      description:
        'Whether to flash the border once for each sale event. If false, do not ask for events. ' +
        "The game's own reduce-motion and reduce-flashing settings win.",
    }),
  },
  {
    title: 'BadgeSettings',
    description:
      "`position` is null until the streamer picks a corner: use the game's own default corner.",
  },
);
export type BadgeSettings = Static<typeof BadgeSettings>;

export const BadgeCursor = Type.String({
  title: 'BadgeCursor',
  description: 'Marks how far the badge has read. Opaque: send it back unchanged.',
  pattern: '^[A-Za-z0-9_-]{1,64}$',
});

export const BadgeEvent = Type.Object(
  {
    id: Type.String({
      pattern: '^[A-Za-z0-9_-]{1,64}$',
      description: 'Names the event. It says nothing about the order or the buyer.',
    }),
    game: GameId,
    occurred_at: Timestamp,
    test: Type.Boolean({
      description: 'True when the streamer sent it from the dashboard to try the badge.',
    }),
  },
  {
    title: 'BadgeEvent',
    description:
      'An anonymous sale with the streamer’s code. It holds no money figure and no buyer.',
  },
);
export type BadgeEvent = Static<typeof BadgeEvent>;

export const BadgeEventsResponse = Type.Object(
  {
    cursor: BadgeCursor,
    interval: Type.Integer({
      minimum: 1,
      description: `Seconds to wait before asking again (now ${BADGE_POLL_SECONDS}).`,
    }),
    events: Type.Array(BadgeEvent, { maxItems: 50, description: 'Oldest first.' }),
  },
  { title: 'BadgeEventsResponse' },
);
export type BadgeEventsResponse = Static<typeof BadgeEventsResponse>;
