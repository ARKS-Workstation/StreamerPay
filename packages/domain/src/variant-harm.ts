import { VARIANT_HARM } from '@sp/config';

/** What became of the emails written from one variant, or from several of them together. */
export interface VariantResults {
  sends: number;
  /** Those that led to an unsubscribe or a spam complaint. */
  harmed: number;
  /** Those after which a creator paused our emails. */
  paused: number;
}

/** The two rates that a variant is held to, each by itself (plan 11.6, P25). */
export const VARIANT_HARMS = ['harmed', 'paused'] as const;
export type VariantHarm = (typeof VARIANT_HARMS)[number];

/**
 * What a variant does more than twice as often as its step on average; nothing before it and the
 * step's others have 30 emails each.
 *
 * The plan's average has the variant's own emails in it, so one of two that are sent equally often
 * could never pass twice of it, whatever it did. Once two people have left, or paused, it is
 * therefore held against the step's others alone, which catches all that the plan's words do and
 * this too. For one person the plan's words stand: more than that would often be chance.
 */
export function variantHarms(own: VariantResults, others: VariantResults): VariantHarm[] {
  if (Math.min(own.sends, others.sends) < VARIANT_HARM.sends) return [];
  return VARIANT_HARMS.filter((harm) => {
    const alone = own[harm] > 1;
    const sends = alone ? others.sends : own.sends + others.sends;
    const people = alone ? others[harm] : own[harm] + others[harm];
    return own[harm] * sends > VARIANT_HARM.times * people * own.sends;
  });
}
