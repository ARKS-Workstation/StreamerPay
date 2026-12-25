import { OVERLAY_PLACES } from '@sp/domain/overlay';
import { Type, type Static } from 'typebox';

/**
 * What the overlay's page and the api say to each other (plan 9.7, T39). Every object is closed: a
 * field that is not here can neither be sent nor get out, and there is none for a price, a country,
 * a buyer or earnings (AT-37). The page takes only the types, so none of this is in its script.
 */
const closed = { additionalProperties: false } as const;

const Place = Type.Enum([...OVERLAY_PLACES], { type: 'string' });

/** Where things stand, as the streamer set it (design 8.3). */
export const Layout = Type.Object(
  {
    alert: Place,
    counter: Place,
    /** Alerts fade in and out, and nothing travels. */
    calm: Type.Boolean(),
    /** Goes up with every change. */
    version: Type.Integer(),
  },
  closed,
);
export type Layout = Static<typeof Layout>;

/** One of the two: the page shows its token once, and after that the ticket it got for it. */
export const TicketRequest = Type.Object(
  {
    token: Type.Optional(Type.String({ maxLength: 100 })),
    ticket: Type.Optional(Type.String({ maxLength: 500 })),
  },
  { ...closed, minProperties: 1, maxProperties: 1 },
);
export type TicketRequest = Static<typeof TicketRequest>;

export const TicketAnswer = Type.Object(
  {
    /** For the `Authorization` header of what it asks next. */
    ticket: Type.String(),
    /** Seconds after which it comes back for a new one. */
    renew_after: Type.Integer(),
    layout: Layout,
  },
  closed,
);
export type TicketAnswer = Static<typeof TicketAnswer>;
