/**
 * What the model's own answers say about whether code may act on them (plan 11.3, P23). Every form
 * we ask it to fill in has `needs_human` and `confidence`.
 */

export const CONFIDENCE = ['high', 'medium', 'low'] as const;
export type Confidence = (typeof CONFIDENCE)[number];

/** Why a founder must look at what the model was asked about, in the words the queue shows. */
export const FOUNDER_REASONS = {
  refused: 'Claude declined to answer',
  cut_off: "Claude's answer was cut off",
  unreadable: "Claude's answer did not fit the form",
  needs_human: 'Claude says a person should read it',
  low_confidence: 'Claude is not sure about it',
} as const;
export type FounderReason = keyof typeof FOUNDER_REASONS;
/** Why there is nothing to read; the others are what a whole answer says about itself. */
export type NoAnswerReason = Exclude<FounderReason, 'needs_human' | 'low_confidence'>;

/** What came of asking the model. Only an answer without a founder's reason is code's to act on. */
export type ModelAnswer<T> = { /** The model that answered. */ model: string } & (
  | { status: 'answered'; output: T; founder: FounderReason | null }
  | { status: 'unanswered'; founder: NoAnswerReason }
);

/** Why a complete answer still needs a founder, or null when code may act on it. */
export function founderReason(answer: {
  needs_human: boolean;
  confidence: Confidence;
}): FounderReason | null {
  if (answer.needs_human) return 'needs_human';
  return answer.confidence === 'low' ? 'low_confidence' : null;
}
