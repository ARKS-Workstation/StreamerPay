import { checkSplitRates } from '@sp/ledger';
import { z } from 'zod';

/**
 * The agreed terms from plan section 2, as code. They change only through a reviewed code
 * change (plan 14.2), never through environment variables. Past orders keep the values in
 * their snapshot (plan 6.3), so changing a value here never touches an order already placed.
 */

/** Bumped whenever any value below changes; stored with every order snapshot. */
export const TERMS_VERSION = '2026-12-08';

const basisPoints = z.number().int().min(0).max(10_000);
const positiveInt = z.number().int().positive();

const gameTermsSchema = z.object({
  slug: z.string().regex(/^[a-z][a-z0-9-]*$/),
  /** T5. List price in US cents before the code discount. */
  list_price_cents: positiveInt,
  /** T5. Cozy and SZR prices are placeholders until the owners set them (open item O1). */
  price_is_placeholder: z.boolean(),
  /** T22, T24. Change-of-mind refund window; a sale clears when it ends. */
  refund_window_days: positiveInt,
  /** T22. Change-of-mind refunds end at this much server-counted playtime. */
  refund_max_play_minutes: positiveInt,
});

export const termsSchema = z
  .object({
    /** T9. A creator code takes this much off the list price. */
    code_discount_bps: basisPoints,
    /** T16. Streamer share of the distributable amount N. */
    creator_bps: basisPoints,
    /** T16. Platform share of N on a sale with no referrer. */
    platform_bps: basisPoints,
    /** T17. A referrer takes the platform's share on their recruits' sales, forever, one level. */
    referral_bps: basisPoints,
    /** T18. How many cleared sales from distinct buyers get the launch boost. */
    boost_sales: positiveInt,
    /** T18. Streamer share of N on a boosted sale. */
    boost_creator_bps: basisPoints,
    /** T25. First payout minimum, and the age and distinct-buyer rule for the sales it includes. */
    first_payout_min_cents: positiveInt,
    first_payout_min_age_days: positiveInt,
    first_payout_min_buyers: positiveInt,
    /** T26. Minimum for every later monthly payout. */
    payout_min_cents: positiveInt,
    /** T30. Claude model used for reply sorting and drafting. */
    ai_model: z.string().min(1),
    /** T31. Most emails a lead gets before engaging. */
    pre_engagement_max_emails: positiveInt,
    /** T32. Minimum gap between two agent-initiated messages to one streamer. */
    nudge_min_gap_days: positiveInt,
    /** T34. Founder-approved message variants per step, and the fast-signal window. */
    max_variants_per_step: positiveInt,
    fast_signal_hours: positiveInt,
    /** T42. After-stream recaps per streamer per day. */
    recap_max_per_day: positiveInt,
    /** T48. Window in which an admin may correct a referral. */
    referral_correction_days: positiveInt,
    /** T60. Playtime heartbeat interval. */
    heartbeat_seconds: positiveInt,
    games: z.array(gameTermsSchema).min(1),
  })
  .superRefine((terms, ctx) => {
    if (terms.creator_bps + terms.platform_bps > 10_000) {
      ctx.addIssue({ code: 'custom', message: 'creator_bps + platform_bps exceeds 100%' });
    }
    if (terms.creator_bps + terms.referral_bps > 10_000) {
      ctx.addIssue({ code: 'custom', message: 'creator_bps + referral_bps exceeds 100%' });
    }
    if (terms.boost_creator_bps < terms.creator_bps) {
      ctx.addIssue({ code: 'custom', message: 'boost_creator_bps is below creator_bps' });
    }
    // The ledger's own rule, so terms that pass here never make every allocation throw: two shares
    // rounded half-up can take a cent more than their sum, so 100% is allowed only when the third
    // share is zero.
    try {
      checkSplitRates({
        creator_bps: BigInt(terms.creator_bps),
        platform_bps: BigInt(terms.platform_bps),
        referral_bps: BigInt(terms.referral_bps),
        boost_creator_bps: BigInt(terms.boost_creator_bps),
      });
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      ctx.addIssue({ code: 'custom', message: `the split rates: ${error.message}` });
    }
    const slugs = terms.games.map((g) => g.slug);
    if (new Set(slugs).size !== slugs.length) {
      ctx.addIssue({ code: 'custom', message: 'game slugs must be unique' });
    }
  });

export type Terms = z.infer<typeof termsSchema>;
export type GameTerms = z.infer<typeof gameTermsSchema>;

const declaredTerms: Terms = {
  code_discount_bps: 1000,
  creator_bps: 3000,
  platform_bps: 500,
  referral_bps: 500,
  boost_sales: 5,
  boost_creator_bps: 5000,
  first_payout_min_cents: 2500,
  first_payout_min_age_days: 30,
  first_payout_min_buyers: 3,
  payout_min_cents: 5000,
  ai_model: 'claude-opus-5-5',
  pre_engagement_max_emails: 3,
  nudge_min_gap_days: 14,
  max_variants_per_step: 3,
  fast_signal_hours: 72,
  recap_max_per_day: 1,
  referral_correction_days: 30,
  heartbeat_seconds: 60,
  games: [
    {
      slug: 'horror',
      list_price_cents: 2999,
      price_is_placeholder: false,
      refund_window_days: 14,
      refund_max_play_minutes: 120,
    },
    {
      slug: 'cozy',
      list_price_cents: 999,
      price_is_placeholder: true,
      refund_window_days: 14,
      refund_max_play_minutes: 120,
    },
    {
      slug: 'szr',
      list_price_cents: 1299,
      price_is_placeholder: true,
      refund_window_days: 14,
      refund_max_play_minutes: 120,
    },
  ],
};

function deepFreeze<T>(value: T): Readonly<T> {
  if (value && typeof value === 'object') {
    for (const inner of Object.values(value)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

/** Validates a set of terms; throws with every problem listed when they are inconsistent. */
export function validateTerms(candidate: unknown): Readonly<Terms> {
  const parsed = termsSchema.safeParse(candidate);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.') || 'terms'}: ${i.message}`);
    throw new Error(`Invalid terms:\n- ${problems.join('\n- ')}`);
  }
  return deepFreeze(parsed.data);
}

/** The agreed terms, validated when this module loads; a bad value stops start-up. */
export const terms: Readonly<Terms> = validateTerms(declaredTerms);

export function gameTerms(slug: string): Readonly<GameTerms> {
  const game = terms.games.find((g) => g.slug === slug);
  if (!game) throw new Error(`Unknown game "${slug}"`);
  return game;
}

/** The values an order stores at creation and never changes (plan 6.3). */
export interface TermsSnapshot {
  terms_version: string;
  game: string;
  list_price_cents: number;
  code_discount_bps: number;
  creator_bps: number;
  platform_bps: number;
  referral_bps: number;
  boost_creator_bps: number;
  boost_sales: number;
  refund_window_days: number;
  refund_max_play_minutes: number;
}

/** Frozen copy of the terms an order for `slug` is placed under. */
export function snapshot(slug: string): Readonly<TermsSnapshot> {
  const game = gameTerms(slug);
  return Object.freeze({
    terms_version: TERMS_VERSION,
    game: game.slug,
    list_price_cents: game.list_price_cents,
    code_discount_bps: terms.code_discount_bps,
    creator_bps: terms.creator_bps,
    platform_bps: terms.platform_bps,
    referral_bps: terms.referral_bps,
    boost_creator_bps: terms.boost_creator_bps,
    boost_sales: terms.boost_sales,
    refund_window_days: game.refund_window_days,
    refund_max_play_minutes: game.refund_max_play_minutes,
  });
}
