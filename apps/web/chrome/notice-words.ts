/**
 * A notice before it goes out: what the server would send, with a slot where a founder's own words
 * go. The server writes the text and the dialog puts the words in as they are typed, so a founder
 * reads what the creator will read.
 */
export interface NoticeView {
  subject: string;
  /** Plain text; an empty line starts a paragraph. */
  body: string;
}

/** The most that a founder writes to a creator, or about one, at a time. */
export const WORDS_MAX = 2000;

/** Stands where a founder's own words go. */
export const WORDS_SLOT = '[[words]]';

/** What stands there while a founder has not written what the notice cannot go without. */
export const WORDS_MISSING = '…';

/**
 * A notice with a founder's words in it, as the server puts them there. Without any, the paragraph
 * goes, or shows that something is `missing`.
 */
export const filledNotice = (body: string, words: string, missing: string | null): string =>
  body
    .split('\n\n')
    .flatMap((paragraph) => {
      if (!paragraph.includes(WORDS_SLOT)) return paragraph;
      const there = words || missing;
      // A function, since `$` means something in a text to put in.
      return there ? paragraph.replace(WORDS_SLOT, () => there) : [];
    })
    .join('\n\n');
