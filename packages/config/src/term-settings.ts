import { terms as agreedTerms, type Terms } from './terms';

/** How a setting's value reads. */
export type SettingKind =
  'cents' | 'bps' | 'days' | 'hours' | 'minutes' | 'seconds' | 'count' | 'text';

/** One agreed value as the console's read-only Settings table shows it (plan 2, 14.2). */
export interface TermSetting {
  /** The plan's term ID, `T5` to `T67`. */
  id: string;
  /** What it is, in a few words. */
  term: string;
  /** The config key, as plan section 2 writes it. */
  key: string;
  value: number | string;
  kind: SettingKind;
  /** For counts: what is counted ("sales", "buyers"). */
  unit?: string;
  /** Plan section 2's Source column, short. */
  source: string;
  /** A placeholder until the owners decide (O1). */
  placeholder?: boolean;
}

const OWNERS = 'Owners';
const CONCEPT = 'Owners’ concept doc';
const PROPOSED = 'Proposed';

/**
 * Every plan section 2 value that has a config key, read from the terms in force (`terms.ts`),
 * so the console shows what the code runs, not a copy. Values change only through a reviewed
 * code change.
 */
export function termSettings(terms: Readonly<Terms> = agreedTerms): TermSetting[] {
  const games = terms.games.flatMap((game): TermSetting[] => [
    {
      id: 'T5',
      term: `List price, ${game.slug}`,
      key: `game.${game.slug}.list_price_cents`,
      value: game.list_price_cents,
      kind: 'cents',
      source: OWNERS,
      ...(game.price_is_placeholder ? { placeholder: true } : {}),
    },
    {
      id: 'T22',
      term: `Refund window, ${game.slug}; a sale clears when it ends (T24)`,
      key: `game.${game.slug}.refund_window_days`,
      value: game.refund_window_days,
      kind: 'days',
      source: `${CONCEPT}; per game proposed`,
    },
    {
      id: 'T22',
      term: `Refund playtime limit, ${game.slug}`,
      key: `game.${game.slug}.refund_max_play_minutes`,
      value: game.refund_max_play_minutes,
      kind: 'minutes',
      source: `${CONCEPT}; per game proposed`,
    },
  ]);
  return [
    ...games.filter((row) => row.id === 'T5'),
    {
      id: 'T9',
      term: 'Buyer discount with a code',
      key: 'code_discount_bps',
      value: terms.code_discount_bps,
      kind: 'bps',
      source: OWNERS,
    },
    {
      id: 'T16',
      term: 'Streamer share of N',
      key: 'creator_bps',
      value: terms.creator_bps,
      kind: 'bps',
      source: CONCEPT,
    },
    {
      id: 'T16',
      term: 'Platform share of N, no referrer',
      key: 'platform_bps',
      value: terms.platform_bps,
      kind: 'bps',
      source: CONCEPT,
    },
    {
      id: 'T17',
      term: 'Referrer share of N, paid by the company',
      key: 'referral_bps',
      value: terms.referral_bps,
      kind: 'bps',
      source: OWNERS,
    },
    {
      id: 'T18',
      term: 'Launch boost: cleared sales from different buyers',
      key: 'boost_sales',
      value: terms.boost_sales,
      kind: 'count',
      unit: 'sales',
      source: OWNERS,
    },
    {
      id: 'T18',
      term: 'Launch boost: streamer share of N',
      key: 'boost_creator_bps',
      value: terms.boost_creator_bps,
      kind: 'bps',
      source: OWNERS,
    },
    ...games.filter((row) => row.id === 'T22'),
    {
      id: 'T25',
      term: 'First payout minimum',
      key: 'first_payout_min_cents',
      value: terms.first_payout_min_cents,
      kind: 'cents',
      source: OWNERS,
    },
    {
      id: 'T25',
      term: 'First payout: sales at least this old',
      key: 'first_payout_min_age_days',
      value: terms.first_payout_min_age_days,
      kind: 'days',
      source: PROPOSED,
    },
    {
      id: 'T25',
      term: 'First payout: distinct buyers',
      key: 'first_payout_min_buyers',
      value: terms.first_payout_min_buyers,
      kind: 'count',
      unit: 'buyers',
      source: PROPOSED,
    },
    {
      id: 'T26',
      term: 'Later monthly payout minimum',
      key: 'payout_min_cents',
      value: terms.payout_min_cents,
      kind: 'cents',
      source: OWNERS,
    },
    {
      id: 'T30',
      term: 'Model for reply sorting and drafting',
      key: 'ai_model',
      value: terms.ai_model,
      kind: 'text',
      source: PROPOSED,
    },
    {
      id: 'T31',
      term: 'Most emails to a lead before they engage',
      key: 'pre_engagement_max_emails',
      value: terms.pre_engagement_max_emails,
      kind: 'count',
      unit: 'emails',
      source: PROPOSED,
    },
    {
      id: 'T32',
      term: 'Least gap between two agent messages',
      key: 'nudge_min_gap_days',
      value: terms.nudge_min_gap_days,
      kind: 'days',
      source: PROPOSED,
    },
    {
      id: 'T34',
      term: 'Approved message variants per step',
      key: 'max_variants_per_step',
      value: terms.max_variants_per_step,
      kind: 'count',
      unit: 'variants',
      source: PROPOSED,
    },
    {
      id: 'T34',
      term: 'Fast-signal window',
      key: 'fast_signal_hours',
      value: terms.fast_signal_hours,
      kind: 'hours',
      source: PROPOSED,
    },
    {
      id: 'T42',
      term: 'After-stream recaps per streamer per day',
      key: 'recap_max_per_day',
      value: terms.recap_max_per_day,
      kind: 'count',
      unit: 'a day',
      source: PROPOSED,
    },
    {
      id: 'T48',
      term: 'Window to correct a referral',
      key: 'referral_correction_days',
      value: terms.referral_correction_days,
      kind: 'days',
      source: PROPOSED,
    },
    {
      id: 'T60',
      term: 'Playtime heartbeat',
      key: 'heartbeat_seconds',
      value: terms.heartbeat_seconds,
      kind: 'seconds',
      source: `${OWNERS}; details proposed`,
    },
  ];
}
