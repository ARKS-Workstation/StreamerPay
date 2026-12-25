import { checkDraft } from '../draft-check';
import type { VariantText } from '../lead-drafts';
import type { LINK_FIX_SLOTS, LinkFixPlatform } from '../link-fix-drafts';
import { termSlotValues, type SlotValues } from '../slots';
import { paragraphsOf } from './lead-note';
import type { NudgeWords } from './nudge';

/** What a stream or a video is called that has no title we can quote. */
const UNTITLED = { youtube: 'your video', twitch: 'your last stream' } as const;

/** Longer titles are cut, so that a subject still shows which one it is. */
const TITLE_MAX = 60;

const letters = new Intl.Segmenter('en', { granularity: 'grapheme' });

function shortened(title: string): string {
  const all = [...letters.segment(title)].map(({ segment }) => segment);
  if (all.length <= TITLE_MAX) return title;
  const start = all.slice(0, TITLE_MAX - 1).join('');
  // Between two words if there is a gap near the end; some languages write without any.
  return `${start.replace(/\s+\S{0,15}$/u, '')}…`;
}

/** The stream or the video whose link is missing (plan 10.4). */
export interface LinkFix {
  platform: LinkFixPlatform;
  /** As we show it (`shownVideoTitle` in @sp/domain); null when nothing of it can be read. */
  title: string | null;
}

/**
 * What the slots of an email about a missing link fill with: the terms in force, and the title in
 * quotation marks. A title that holds a link of somebody else’s is not quoted, since no email of
 * ours carries one (11.5).
 */
export function linkFixValues(
  { platform, title }: LinkFix,
  ourHosts: readonly string[],
): SlotValues {
  const quoted = `“${shortened(title ?? '')}”`;
  const fits =
    title !== null &&
    !/[{}]/.test(quoted) &&
    !checkDraft(quoted, { ourHosts }).some(({ kind }) => kind === 'link');
  const own: Record<(typeof LINK_FIX_SLOTS)[number], string> = {
    title: fits ? quoted : UNTITLED[platform],
  };
  return { ...termSlotValues(), ...own };
}

/**
 * The email about a missing link (design 10.2 Note): an approved wording, and under it the text to
 * paste, word for word as on the dashboard. The send job checks and lays it out like every nudge.
 */
export const linkFixWords = (
  wording: Omit<VariantText, 'step'> & { signature: string },
  { text, ...fix }: LinkFix & { text: string },
  { origin, ourHosts }: { origin: string; ourHosts: readonly string[] },
): NudgeWords => ({
  leadsWith: 'fix',
  subject: wording.subject,
  preheader: wording.preheader,
  paragraphs: paragraphsOf(wording.body),
  paste: text,
  button: { label: 'Open your dashboard', href: `${origin}/dashboard` },
  signature: wording.signature,
  values: linkFixValues(fix, ourHosts),
});
