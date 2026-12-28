/**
 * How fast we have to be under load. The plan asks for "the latency targets written in the script"
 * and names no figures, so these are ours. Each is measured where whoever asks is, in milliseconds.
 */
export interface Target {
  /** 95 of 100 are at least this fast, and 99 of 100 as fast as the second. */
  p95: number;
  p99: number;
}

/**
 * 2,000 overlays, each asking every 5 to 10 seconds. Nobody waits for one of these answers, but they
 * must not keep the api from its other work, and a sale must be on the stream within a minute (plan
 * 15, M4 exit).
 */
export const OVERLAY_TARGETS = {
  /** The page that OBS opens. */
  'the page': { p95: 500, p99: 1_000 },
  /** A ticket for the token in its address. */
  'a ticket': { p95: 500, p99: 1_000 },
  'what is new': { p95: 250, p99: 500 },
  /** From the sale to its alert. An overlay asks every 10 seconds at the slowest. */
  'until it is on the stream': { p95: 11_000, p99: 12_000 },
  /** What the api does meanwhile for somebody else. */
  'a chat command meanwhile': { p95: 250, p99: 500 },
} as const satisfies Record<string, Target>;

/**
 * A buyer's way from a streamer's link to the payment page and back. Nobody who buys a game waits for
 * a second, 19 times out of 20, and Stripe hears from our webhook long before it would send an event
 * again. Stripe's own time is in none of these: its stand-in answers at once.
 */
export const CHECKOUT_TARGETS = {
  /** The game's page, behind a streamer's link. */
  'the game’s page': { p95: 500, p99: 1_000 },
  /** The summary: "Check your order". */
  'the summary': { p95: 500, p99: 1_000 },
  /** "Continue to payment": opens the order and has Stripe make its page. */
  'continue to payment': { p95: 800, p99: 1_500 },
  /** Our page that leads on to Stripe's. */
  'on to Stripe': { p95: 500, p99: 1_000 },
  /** Back from Stripe: "It's yours", which asks Stripe itself about the payment. */
  'back from Stripe': { p95: 500, p99: 1_000 },
  /** Our answer to Stripe's message that somebody paid. */
  'the webhook': { p95: 500, p99: 1_000 },
  /** From the payment to the game in the buyer's library. The worker looks every two seconds. */
  'until the game is theirs': { p95: 5_000, p99: 10_000 },
  /** And to the streamer's share in the ledger. */
  'until the ledger has it': { p95: 5_000, p99: 10_000 },
} as const satisfies Record<string, Target>;

export type CheckoutMeasure = keyof typeof CHECKOUT_TARGETS;

/** What was measured of one thing. */
export interface Measured extends Target {
  count: number;
  p50: number;
  max: number;
}

/** The value that so many of 100 are at or under: the nearest one that was measured. */
function percentile(sorted: readonly number[], of100: number): number {
  return sorted[Math.max(0, Math.ceil((sorted.length * of100) / 100) - 1)] ?? 0;
}

export function measured(times: readonly number[]): Measured {
  const sorted = [...times].sort((a, b) => a - b);
  const at = (of100: number) => Math.round(percentile(sorted, of100));
  return { count: sorted.length, p50: at(50), p95: at(95), p99: at(99), max: at(100) };
}

/** What is wrong with it, in words; empty when it meets its target. */
export function missed(name: string, got: Measured, target: Target): string[] {
  if (got.count === 0) return [`${name}: nothing was measured`];
  return (['p95', 'p99'] as const).flatMap((which) =>
    got[which] > target[which]
      ? [`${name}: ${which} is ${got[which]} ms, and may be ${target[which]} ms`]
      : [],
  );
}
