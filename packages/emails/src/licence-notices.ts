import { NOTICE_DAYS } from '@sp/config';

import { noticeDay } from './notices';

/**
 * What we write to somebody about the licence of a copy they have (Game Licence section 14, Buyer
 * Terms 18.4 to 18.9): that we plan to end it, and what follows. Each text says what the clause behind it
 * promises to say. A founder's own words go in as they are, and a founder's first name stands under
 * the email. As with every notice, it names no other buyer.
 */

/** A notice before it has the name of its conversation in the subject, and a founder's under it. */
export interface LicenceNotice {
  subject: string;
  /** Plain text; an empty line starts a paragraph. */
  body: string;
}

/** The points of clause 14.1, as `LICENCE_BREACHES` in @sp/domain names them. */
export type Breach = 'copies' | 'bypass' | 'attack' | 'fraud' | 'repeated';

/** What each one is, in the words of the clause. */
export const BREACH_IS: Readonly<Record<Breach, { clause: string; is: string }>> = {
  copies: {
    clause: '14.1 (a)',
    is: 'handing out, selling or renting copies of the Game, or sharing your account or licence with people outside your household',
  },
  bypass: {
    clause: '14.1 (b)',
    is: 'getting around the licence check, the device limit or the playtime count, or helping others do it',
  },
  attack: { clause: '14.1 (c)', is: 'attacking our servers' },
  fraud: {
    clause: '14.1 (d)',
    is: 'getting your copy by fraud, for example with a stolen card',
  },
  repeated: {
    clause: '14.1 (e)',
    is: 'breaking another rule in clause 8.1 again after we asked you in writing to stop',
  },
};

const PUT_RIGHT: Readonly<Record<Breach, string>> = {
  copies:
    'Take down every copy that you handed out, stop sharing your account, and remove the devices of people outside your household.',
  bypass:
    'Play an unchanged copy from your library, and take down whatever helps others get around the check.',
  attack: 'Stop it, and tell us what happened.',
  fraud: 'If you paid yourself, or were allowed to use the card, tell us how you paid.',
  repeated: 'Stop doing it, and tell us that you have.',
};

const PAUSED =
  'While it’s paused you can’t download, activate or renew it. A device that’s already activated can play on until its offline time runs out.';
const OTHERS = {
  bought: 'Your other games stay as they are, and so does any refund that the law gives you.',
  free: 'Your other games stay as they are.',
} as const;

const notice = (
  subject: string,
  paragraphs: readonly (string | null | false)[],
): LicenceNotice => ({
  subject,
  body: paragraphs
    .map((paragraph) => (paragraph ? paragraph.trim() : ''))
    .filter(Boolean)
    .join('\n\n'),
});

const rule = (breach: Breach) => {
  const { clause, is } = BREACH_IS[breach];
  return `That breaks clause ${clause} of our Game Licence: ${is}.`;
};

/** Clauses 14.3 and 14.4: who reads what they answer, until when, and what holds until then. */
const objection = (origin: string, until: string) =>
  `If you think we’re wrong, reply to this email or write to us at ${origin}/contact. A person reads it and decides, and you get an answer with our reasons within ${NOTICE_DAYS.objection} days. ${until}`;

export interface PlannedEnd {
  game: string;
  breach: Breach;
  /** What we think happened, in a founder's own words. */
  facts: string;
  /** It is paused already (14.4). */
  paused: boolean;
  /** They bought it. */
  bought: boolean;
  /** The day it ends (14.2). */
  endsOn: Date;
  origin: string;
}

/** We plan to end a licence: why, how to put it right, until when, and how to object (14.2 to 14.4). */
export function plannedEndNotice(plan: PlannedEnd): LicenceNotice {
  const { game, breach, paused, origin } = plan;
  const day = noticeDay(plan.endsOn);
  return notice(
    paused ? `We’ve paused your copy of ${game}` : `We plan to end your licence for ${game}`,
    [
      paused
        ? `We’ve paused your copy of ${game}, because waiting would do serious harm (clause 14.4 of our Game Licence), and we plan to end its licence on ${day}. ${PAUSED}`
        : `We plan to end your licence for ${game} on ${day}. Until then nothing changes, and you can play it.`,
      `What we think happened: ${plan.facts}`,
      rule(breach),
      `How to put it right: ${PUT_RIGHT[breach]} Then reply to this email. If you do that before ${day}, you keep the game.`,
      objection(
        origin,
        paused
          ? 'If we were wrong, you get it back at once.'
          : 'Your licence keeps working until then.',
      ),
      `If you do neither, the licence ends on ${day}. ${OTHERS[plan.bought ? 'bought' : 'free']}`,
    ],
  );
}

/** A copy is paused after they were told that its licence will end (14.4). */
export function pausedNotice(pause: {
  game: string;
  /** What has happened since, in a founder's own words. */
  facts: string;
  toldAt: Date;
  origin: string;
}): LicenceNotice {
  return notice(`We’ve paused your copy of ${pause.game}`, [
    `On ${noticeDay(pause.toldAt)} we wrote to you that we plan to end your licence for ${pause.game}. We’ve paused it now, because waiting would do serious harm (clause 14.4 of our Game Licence). ${PAUSED}`,
    `What we think happened: ${pause.facts}`,
    objection(pause.origin, 'If we were wrong, you get it back at once.'),
  ]);
}

export interface KeptLicence {
  game: string;
  /** They put it right, or we were wrong. */
  why: 'fixed' | 'wrong';
  /** It was paused. */
  paused: boolean;
  /** Its payment is in dispute at their bank, which keeps it on hold. */
  disputed: boolean;
  /** What a founder adds, if anything. */
  words: string;
}

const STILL_DISPUTED =
  'It stays on hold for another reason: your bank is looking into the payment. When that ends in our favor, you can play again.';

/** They keep the licence, and a paused copy works again (14.3, 14.4, Buyer Terms 18.7). */
export function keptNotice({ game, why, paused, disputed, words }: KeptLicence): LicenceNotice {
  return notice(`You keep your licence for ${game}`, [
    why === 'fixed'
      ? `Thanks for putting it right. You keep your licence for ${game}.`
      : `We looked at it again, and we were wrong. You keep your licence for ${game}, and we’re sorry for the trouble.`,
    words,
    disputed
      ? STILL_DISPUTED
      : paused && 'It isn’t paused any more: you can download, activate and play it as before.',
  ]);
}

export interface EndedLicence {
  game: string;
  breach: Breach;
  /** Our reasons, and our answer to what they wrote, in a founder's own words. */
  words: string;
  /** When we told them that it would end. */
  toldAt: Date;
  bought: boolean;
  origin: string;
}

/** The licence has ended for a breach: why, what that means, and that they can still object (14.5, 18.6). */
export function endedNotice(ended: EndedLicence): LicenceNotice {
  const { game } = ended;
  return notice(`Your licence for ${game} has ended`, [
    `Your licence for ${game} has ended, as we wrote to you on ${noticeDay(ended.toldAt)}.`,
    ended.words && `Our reasons: ${ended.words}`,
    rule(ended.breach),
    `Please stop playing it, uninstall it and delete your copies. ${OTHERS[ended.bought ? 'bought' : 'free']}`,
    objection(
      ended.origin,
      'You can also go to a consumer body or to court. If we were wrong, you get it back.',
    ),
  ]);
}

/** They gave a licence up for good, as they asked (14.6). */
export function gaveUpNotice({ game, bought }: { game: string; bought: boolean }): LicenceNotice {
  return notice(`You gave up your licence for ${game}`, [
    `You asked us to end your licence for ${game} for good, and it has ended. Please uninstall the game and delete your copies. Your other games stay as they are.`,
    bought &&
      'This isn’t a refund. If you wanted your money back, reply to this email right away, and a person looks at it.',
    'If you didn’t ask for this, reply right away, and you get it back.',
  ]);
}

/** We give back a licence that had ended: we were wrong, or they ask for it (Buyer Terms 18.7). */
export function givenBackNotice(back: {
  game: string;
  /** We were wrong to end it, or they gave it up and want it back. */
  why: 'wrong' | 'asked';
  disputed: boolean;
  words: string;
}): LicenceNotice {
  const { game } = back;
  return notice(`You have your licence for ${game} back`, [
    back.why === 'asked'
      ? `You asked us for your licence for ${game} back, and you have it again.`
      : `We were wrong to end your licence for ${game}. You have it again, and we’re sorry for the trouble.`,
    back.words,
    back.disputed ? STILL_DISPUTED : 'You can download, activate and play it as before.',
  ]);
}
