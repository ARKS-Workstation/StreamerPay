/**
 * The stream overlay's vocabulary (plan 9.7, design 8.3): where its page is, where things stand on
 * it, what it counts and what it says. The overlay's own page, the api, the database checks and the
 * dashboard share it, and it runs in a browser. Nothing in it can say a price, a country, a buyer or
 * an amount (AT-37).
 */

/** The page that OBS shows, `/o#<token>`. The rest of its requests stand under it. */
export const OVERLAY_PATH = '/o';
export const OVERLAY_TICKET_PATH = '/o/ticket';
export const OVERLAY_EVENTS_PATH = '/o/events';

/** Where the alert and the counter can stand: never both in the same place. */
export const OVERLAY_PLACES = [
  'top_left',
  'top_center',
  'top_right',
  'bottom_left',
  'bottom_right',
] as const;
export type OverlayPlace = (typeof OVERLAY_PLACES)[number];

/**
 * What the counter counts: sales since this stream began, since midnight where the streamer is, or
 * ever, or the people who want to hear of the launch.
 */
export const OVERLAY_COUNTERS = ['stream', 'today', 'all_time', 'signups'] as const;
export type OverlayCounter = (typeof OVERLAY_COUNTERS)[number];

/** What stands over the number. */
export const OVERLAY_COUNTER_LABELS: Readonly<Record<OverlayCounter, string>> = {
  stream: 'Sales this stream',
  today: 'Sales today',
  all_time: 'Sales all time',
  signups: 'Launch sign-ups',
};

/** What an alert is about. */
export const OVERLAY_ALERT_KINDS = ['sale', 'signup'] as const;
export type OverlayAlertKind = (typeof OVERLAY_ALERT_KINDS)[number];

/**
 * An alert's first line. The number stands by itself, since it rolls when more of the same come in;
 * for one alone there is none.
 */
export function overlayAlertLine(alert: { kind: OverlayAlertKind; game: string; count: number }): {
  count: string | null;
  words: string;
} {
  const { kind, game, count } = alert;
  if (kind === 'signup') {
    return count === 1
      ? { count: null, words: `New launch sign-up for ${game}` }
      : { count: overlayNumber(count), words: `new launch sign-ups for ${game}` };
  }
  return count === 1
    ? { count: null, words: `Someone just got ${game}` }
    : { count: overlayNumber(count), words: `people just got ${game}` };
}

/** What stands before the code on an alert's second line. */
export const overlayCodeLead = (kind: OverlayAlertKind): string =>
  kind === 'sale' ? 'with code' : 'code';

/** A number as the overlay writes it: "1,204". */
export const overlayNumber = (value: number): string =>
  String(value).replace(/\B(?=(\d{3})+$)/g, ',');
