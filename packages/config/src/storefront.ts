/**
 * How the store's prices treat sales tax and VAT (open item O6, which the accountant answers):
 * `exclusive` adds it at checkout, `inclusive` means the price already holds it. The price block's
 * tax note (design 7.2) reads it, and so will Stripe's `tax_behavior` (plan 6.1 step 5).
 */
export type PriceTaxBehavior = 'exclusive' | 'inclusive';

export const PRICE_TAX_BEHAVIOR: PriceTaxBehavior = 'exclusive';

/**
 * How long a buyer's browser keeps the creator code it carries, in seconds. `null` keeps it until
 * the browser closes, which is the plan's "kept in the session" (6.1 step 1) for a visitor who has
 * not signed in. The owners decide it, against T11 (cookies alone earn nothing) and with the
 * lawyer's cookie decision (M1a.44).
 */
export const CODE_COOKIE_SECONDS: number | null = null;

/**
 * How long one browser opening one link again and again is still the same visit (plan 9.3): half
 * an hour, the length web statistics usually give a visit.
 */
export const VISIT_WINDOW_SECONDS = 30 * 60;

/**
 * Whether opening a streamer's link gives the browser a device ID, whose hash the visit keeps.
 * Plan 10.6 asks for it, and `true` is the plan as written. It is off until the owners and their
 * lawyer have decided on cookies (M1a.44, `docs/legal/cookie-and-device-id-decision.md`), whose
 * draft recommends none on link visits: until then a visit neither sets the cookie nor reads it.
 */
export const DEVICE_ID_ON_VISITS: boolean = false;

/**
 * How long a browser keeps its device ID (plan 10.6, 13), in seconds, from when it was given: the
 * 90 days raw visits are kept (P20). Nothing extends it. It belongs to the same decision.
 */
export const DEVICE_COOKIE_SECONDS = 90 * 24 * 3600;

/** How many of a streamer's latest videos their page shows (plan 9.9): one row of cards. */
export const CREATOR_PAGE_VIDEOS = 3;

/** How long a buyer has on Stripe's page (plan 6.1 step 5), which is also the shortest it allows. */
export const CHECKOUT_MINUTES = 30;
