/**
 * The AI assistant of the help pages (plan 14.1, T66). Every answer costs money and time, so there is
 * an end to each: past it the support form opens, with what was asked in it.
 */
export const ASSISTANT = {
  /** Characters of one question. */
  questionMax: 1_000,
  /** Questions in one conversation. */
  questions: 10,
  /** Questions of one person within a day. */
  questionsADay: 20,
  /** What the answers to one person may cost within a day, and those to everybody, in cents. */
  centsADay: { person: 60, everybody: 1_000 },
  /** How often it may look something up for one answer. */
  lookups: 3,
  /** How long an answer may take, in seconds. */
  seconds: 45,
} as const;

/**
 * What the Claude API charges for the model in `ai_model`, in cents for a million tokens (P23): they
 * change together. Cached instructions are written for a quarter more, and read for a twentieth.
 */
export const AI_PRICES = { input: 400, cacheWrite: 500, cacheRead: 20, output: 2_000 } as const;
