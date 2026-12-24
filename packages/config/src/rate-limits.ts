/**
 * The route limits (plan 3.10), one table for every service. Proposed defaults: the plan names the
 * routes but no numbers, so these are recorded in docs/PROGRESS.md for owner sign-off. A request is
 * refused when any of its limits is used up in the current window.
 */
export interface Limit {
  limit: number;
  windowSeconds: number;
}

export interface RouteLimits {
  /** Per client IP (hashed). */
  ip?: Limit;
  /** Per account, or per email address or game install before there is an account (hashed). */
  account?: Limit;
}

export const ROUTE_LIMITS = {
  'email_code.send': {
    ip: { limit: 10, windowSeconds: 900 },
    account: { limit: 5, windowSeconds: 900 },
  },
  'email_code.verify': {
    ip: { limit: 30, windowSeconds: 900 },
    account: { limit: 10, windowSeconds: 900 },
  },
  notify_me: { ip: { limit: 10, windowSeconds: 3600 } },
  'activate.user_code': {
    ip: { limit: 20, windowSeconds: 900 },
    account: { limit: 20, windowSeconds: 900 },
  },
  // Starting an activation. The account is the game's install.
  'device_code.create': {
    ip: { limit: 60, windowSeconds: 900 },
    account: { limit: 10, windowSeconds: 900 },
  },
  // Over it, a poll gets slow_down, not rate_limited. How fast one device code may be polled
  // (RFC 8628) is kept on its own row, `device_codes.last_polled_at`, to the second.
  'device_code.poll': { ip: { limit: 600, windowSeconds: 60 } },
  // A game refreshes about once a day. The account is its install.
  'token.refresh': {
    ip: { limit: 300, windowSeconds: 60 },
    account: { limit: 20, windowSeconds: 3600 },
  },
  // Each lookup spends YouTube quota (10.2), one or two units.
  'channel_link.find': {
    ip: { limit: 60, windowSeconds: 3600 },
    account: { limit: 20, windowSeconds: 3600 },
  },
  'description_code.check': {
    ip: { limit: 30, windowSeconds: 3600 },
    account: { limit: 10, windowSeconds: 3600 },
  },
  'checkout.create': {
    ip: { limit: 20, windowSeconds: 3600 },
    account: { limit: 10, windowSeconds: 3600 },
  },
  'crash.upload': { ip: { limit: 30, windowSeconds: 3600 } },
  'visit.log': { ip: { limit: 120, windowSeconds: 60 } },
  // A creator code typed in the store. Codes are public and a whole audience may share an address,
  // so it only stops a flood.
  'code.apply': { ip: { limit: 120, windowSeconds: 60 } },
  // Console passkey ceremonies (options and verification, sign-in and registration).
  'console.passkey': { ip: { limit: 30, windowSeconds: 900 } },
} as const satisfies Record<string, RouteLimits>;

export type RateLimitedRoute = keyof typeof ROUTE_LIMITS;
