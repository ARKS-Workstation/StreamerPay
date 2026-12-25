import {
  contentOfLinkEmail,
  LINK_FIX_TEMPLATE_ID,
  linkEmailKey,
  missingLink,
  offerNudge,
  type OnMissing,
  type TransactionalQueue,
} from '@sp/db';
import { shownVideoTitle } from '@sp/domain';
import { LINK_FIX_DRAFTS, LINK_FIX_SLOTS, linkFixWords } from '@sp/emails';

import { RenderRefused, type NudgeTemplate } from './messages';
import { chosenWording, nextWording } from './wording';

/**
 * The email about a missing link (plan 10.4, step 3). A look that finds a link missing offers it in
 * its own transaction, so a crash can lose neither without the other, and each stream or video is
 * offered once. If the message gate has something against it, or no wording is approved, there is
 * no email: the text stays on the dashboard and goes into the next recap (step 4,
 * `linksForRecap`). It holds the 14 days between nudges like any other.
 */

export interface LinkFixDeps {
  /** Takes the send job, in the transaction that queues the message. */
  queue: TransactionalQueue;
  /** PUBLIC_ORIGIN, for the link to paste. */
  origin: string;
}

/** Offers the streamer an email about a link that a look has just found missing. */
export const offerLinkFix =
  ({ queue, origin }: LinkFixDeps, requestId: string): OnMissing =>
  async (tx, { creatorId, contentId, since, now }) => {
    const link = await missingLink(tx, { creatorId, contentId, now, origin });
    // It has no card either: the match may be wrong, or a later stream speaks for this one.
    if (!link) return;
    const wording = await nextWording(tx, LINK_FIX_DRAFTS[link.platform].step, LINK_FIX_SLOTS);
    if (!wording) return;
    await offerNudge(tx, queue, {
      ...{ kind: 'nudge', creatorId, templateId: LINK_FIX_TEMPLATE_ID, variantId: wording.id },
      ...{ idempotencyKey: linkEmailKey(contentId), requestId, now, since },
    });
  };

/**
 * What the email says, read again as it goes out: the wording chosen for it, which a founder may
 * have retired since, around the text as the dashboard has it now. Nothing is left to say once the
 * link is there, the video is gone, or a later stream speaks for this one.
 */
export const linkFixTemplate: NudgeTemplate = {
  kind: 'nudge',
  words: async (message, { sql, origin, ourHosts, now }) => {
    const { creatorId, variantId } = message;
    const contentId = contentOfLinkEmail(message.idempotencyKey);
    if (!creatorId || !variantId || !contentId) {
      throw new RenderRefused('not an email about a missing link, with a wording');
    }
    const link = await missingLink(sql, { creatorId, contentId, now, origin });
    if (!link) return null;
    return linkFixWords(
      await chosenWording(sql, variantId, LINK_FIX_DRAFTS[link.platform].step),
      { platform: link.platform, title: shownVideoTitle(link.title), text: link.text },
      { origin, ourHosts },
    );
  },
};
