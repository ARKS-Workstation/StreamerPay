/**
 * Answers to people who write to us (plan 11.3, P22): what is kept of the draft the model writes,
 * and the text a founder sends.
 */

/** The longest answer, and the longest subject line, that goes out. */
export const ANSWER_MAX = 5_000;
export const ANSWER_SUBJECT_MAX = 200;
/** The longest note on what no approved answer covers. */
const MISSING_MAX = 300;

/** Every space that is not the plain one, a line's end included: they read as one. */
const ODD_SPACE = /[\t\u{00A0}\u{1680}\u{2000}-\u{200A}\u{202F}\u{205F}\u{3000}]/gu;
/**
 * Characters that show nothing: they come along with text that is pasted from a page or a document,
 * and whoever pasted it cannot see them to take them out. The ones that hold an emoji together stay.
 */
const SHOWS_NOTHING =
  /[\u{00AD}\u{061C}\u{180E}\u{200B}\u{200C}\u{200E}\u{200F}\u{202A}-\u{202E}\u{2060}-\u{206F}\u{FEFF}]|[^\P{Cc}\n]/gu;

/**
 * Text that someone typed or pasted, as it can go out: one kind of line end and of space, nothing
 * that cannot be seen, no more than one empty line in a row.
 */
export function letterText(text: string): string {
  return text
    .normalize('NFC')
    .replace(/\r\n?|[\u{0085}\u{2028}\u{2029}]/gu, '\n')
    .replace(ODD_SPACE, ' ')
    .replace(SHOWS_NOTHING, '')
    .replace(/ +$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** `letterText` in one line, for a subject or a name. */
export const letterLine = (text: string): string => letterText(text).replace(/\s+/g, ' ');

/** The model's draft of an answer. */
export interface AnswerDraft {
  /** Which approved answers it used, by the short names it was given them under. */
  answers_used: readonly string[];
  /** What the person asks that none of them covers. */
  not_covered: string;
  /** The answer, without a greeting or a name under it; empty when nothing covers the question. */
  draft: string;
}

/** Text cut to `max` characters, ending in an ellipsis when something was cut. */
const cut = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '')}…`;

/**
 * What is kept of a draft: only answers it was really given, one line on what is missing, and a text
 * no longer than an answer may be. A text that names none of the answers it was given is the model's
 * own idea of what we would say, so none of it is kept. Whether the rest may go out is for the
 * draft check (11.5).
 */
export function keptDraft(
  said: AnswerDraft,
  given: ReadonlyMap<string, string>,
): { text: string; missing: string; answerIds: string[] } {
  const ids = said.answers_used.flatMap((name) => given.get(name.trim().toUpperCase()) ?? []);
  const text = ids.length > 0 ? letterText(said.draft.slice(0, 2 * ANSWER_MAX)) : '';
  return {
    text: cut(text, ANSWER_MAX),
    missing: cut(letterLine(said.not_covered.slice(0, 2 * MISSING_MAX)), MISSING_MAX),
    // Nothing is drafted from an answer when there is no draft.
    answerIds: text ? [...new Set(ids)] : [],
  };
}

/** The subject of an answer: theirs, with one "Re:" in front, however many programs added one. */
export function answerSubject(subject: string): string {
  const theirs = letterLine(subject).replace(/^(?:(?:re|aw|sv|vs|antw|odp|ref|rif)\s*:\s*)+/i, '');
  if (!theirs) return 'Re: Your email';
  return cut(`Re: ${theirs}`, ANSWER_SUBJECT_MAX);
}
