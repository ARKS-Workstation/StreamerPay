import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** What the UI checks' server (`scripts/e2e-server.ts`) leaves for the checks. */
export interface E2eState {
  /** Superuser URL of the server's throwaway database. */
  adminUrl: string;
  /** A founder (console owner) with no passkey yet. */
  founderUserId: string;
  /** A creator, handle `maya`. */
  creatorUserId: string;
  /** An unsubscribe token for each of `UNSUBSCRIBE_ADDRESSES`, made with the server's key. */
  unsubscribeTokens: Record<UnsubscribeAddress, string>;
  /** Each of `JOIN_LEADS` and the lead token its E1's button carries to `/join`. */
  joinLinks: Record<JoinLead, { leadId: string; token: string }>;
  /** The server's throwaway sealing key, for checks that store what it has to open. */
  sealingKeys: string;
  /** The stand-in for Twitch the dev server signs in with (`support/mock-twitch.ts`). */
  twitchOrigin: string;
  /** The stand-in for Google (`support/mock-google.ts`). */
  googleOrigin: string;
  /** The stand-in for the YouTube Data API (`support/mock-youtube.ts`). */
  youtubeOrigin: string;
  /** The stand-in for the public `assets` bucket (`support/mock-assets.ts`). */
  assetsOrigin: string;
  /** The stand-in for Cloudflare Turnstile (`support/mock-turnstile.ts`). */
  turnstileOrigin: string;
  /** The stand-in for Stripe (`StripeStandIn` of `@sp/integrations/fixtures`). */
  stripeOrigin: string;
  /** The server's throwaway release keys (PEM), for checks that register a signed release. */
  releaseKeys: Record<'current' | 'former', string>;
}

/**
 * Leads the server sends E1 to, for `/join` (plan 11.2). `scanner`'s link is only ever opened and
 * crawled, never pressed, and nothing else may touch this lead: it has to stay unengaged across
 * reruns. `clicker` presses a button.
 */
export const JOIN_LEADS = {
  scanner: 'scanned.link@example.test',
  clicker: 'pressed.button@example.test',
  /** Signs in with Twitch from E1's button (M1a.24). */
  signer: 'signed.up@example.test',
  /** Goes to Twitch from E1's button and cancels there. */
  canceller: 'cancelled.at.twitch@example.test',
  /** Signs in with Google from E1's button (M1a.25). */
  tuber: 'signed.up.tuber@example.test',
  /** Writes back: the replies in the founder queue are theirs (`support/replies.ts`). */
  writer: 'wrote.back@example.test',
} as const;

export type JoinLead = keyof typeof JOIN_LEADS;

/**
 * Addresses the server makes unsubscribe links for (design 7.3 pages). `unsubscribed` is seeded
 * unsubscribed and `bounced` with a bounce; the others start with no suppression.
 */
export const UNSUBSCRIBE_ADDRESSES = {
  /** Only ever opened, never unsubscribed: GET checks and the confirm page's screenshots. */
  visitor: 'visitor@example.test',
  /** Presses the button and saves preferences. */
  button: 'button.press@example.test',
  /** Takes a one-click POST. */
  oneClick: 'one.click@example.test',
  /** Unsubscribes, then signs up for a launch email. */
  listed: 'wants.one.launch@example.test',
  unsubscribed: 'already.gone@example.test',
  bounced: 'bounced.away@example.test',
} as const;

export type UnsubscribeAddress = keyof typeof UNSUBSCRIBE_ADDRESSES;

/**
 * Where the dev server reads a visitor's address, as App Platform's proxy names it in production.
 * A check that plays people at different addresses sends it; without it the address is unknown.
 */
export const E2E_IP_HEADER = 'x-e2e-client-ip';

/** The dev server's database login: throwaway, on a throwaway database. */
export const E2E_LOGIN = { user: 'sp_e2e_web', password: 'e2e' };

/** Where the server writes its state, per port, so a reused server is found again. */
export const e2eStatePath = (port: number): string =>
  join(tmpdir(), `streamerpay-e2e-${port}.json`);
