/**
 * The copy guardrail (design 9.4, 12.7): the money pitch is always "30% of each sale after sales
 * tax and card fees", and some phrases never appear. Run over every UI string, email template and
 * chat template by `copy.test.ts`.
 */

/** Phrases that never appear in our copy (design 12.7). */
export const BANNED_PHRASES = [
  '30% of the price',
  'of every sale',
  'downline',
  'upline',
  'earn up to',
  'passive income',
  'guaranteed',
] as const;

/** What every sentence giving a percentage of sales must say (T20). */
export const SALES_QUALIFIER = 'after sales tax and card fees';

/** A percentage: a number or a template slot followed by %, or the word "percent". */
const PERCENTAGE = /(\d|\}\})\s?%|\bper ?cent\b/i;
const SALE_WORD = /\bsales?\b/i;
/** The one percentage of sales that is no share of them: how many were disputed (Creator Terms 27). */
const DISPUTE_RATE = /% of your sales in the last \S+ days were disputed/i;

/** Text as a reader sees it: one line, with typographic spaces made plain. */
const normalize = (text: string): string => text.replace(/[\s\u00a0\u202f]+/g, ' ').trim();

/** Sentences, split after a full stop, question or exclamation mark followed by a space. */
export function sentences(text: string): string[] {
  return normalize(text)
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => sentence !== '');
}

/** Everything wrong with one piece of copy; empty when it is fine. */
export function copyProblems(text: string): string[] {
  const problems: string[] = [];
  const plain = normalize(text);
  const lower = plain.toLowerCase();
  for (const phrase of BANNED_PHRASES) {
    if (lower.includes(phrase)) problems.push(`says "${phrase}"`);
  }
  for (const sentence of sentences(plain)) {
    if (
      PERCENTAGE.test(sentence) &&
      SALE_WORD.test(sentence) &&
      !DISPUTE_RATE.test(sentence) &&
      !sentence.toLowerCase().includes(SALES_QUALIFIER)
    ) {
      problems.push(`gives a share of sales without "${SALES_QUALIFIER}": "${sentence}"`);
    }
  }
  return problems;
}
