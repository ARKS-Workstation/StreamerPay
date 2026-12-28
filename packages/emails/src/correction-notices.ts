import { formatShare, terms } from '@sp/config';

import { inCommon, notice, noticeDay, objection, type Notice } from './notices';
import { whatTheyPay, whichSales } from './sale-names';

/**
 * What we write when a founder has put right whose a code is, who invited a streamer, or whether a sale
 * counts (Creator Terms 6.7, 6.8, 8.4, 8.6, 36.10, 36.24). The rules of `notices.ts` hold here too. Whoever invited a streamer
 * is never told which one we mean (36.18), and whoever loses a code never learns whose it is now.
 */

/** Who has to say so when it was not them, or not right, though they need not object to anything. */
const MISTAKE = 'If that’s a mistake, reply to our email.';

/** What becomes of a code that does not work at the moment. */
const LATER = 'It works as soon as your account does.';

export interface CodeMoved {
  /** The code that somebody else has now. */
  was: string;
  /** The one that they share from now on. */
  code: string;
  /** It was made just now; or else they had it already, beside the other. */
  isNew: boolean;
  /** Their account is neither suspended nor still being set up. */
  works: boolean;
  origin: string;
}

/** Their code was the name of somebody else's channel (6.7, 6.8). */
export function codeMovedNotice(moved: CodeMoved): Notice<'code'> {
  const { was, code, isNew, works, origin } = moved;
  const rest = 'You lose no commission, and your account and your page stay as they are.';
  return notice('code', isNew ? `Your code is ${code} now` : `${was} isn’t your code any more`, [
    `${was} is the name of a well-known channel that belongs to someone else, so we gave the code to that channel. We may only do that with a code that has never had a credited sale (Creator Terms 6.7).`,
    isNew
      ? `Your new code is ${code}. ${works ? 'It works on every game from now on.' : LATER} ${rest}`
      : `Your code ${code} stays yours. ${rest}`,
    `Swap ${was} for ${code} wherever you share it: in links, panels, chat commands and your invite link. What comes in with ${was} counts for the other channel from now on, and so do the launch sign-ups it already had.`,
    objection(origin),
  ]);
}

/** A code is theirs now: their channel's name, or the one they had with an earlier account. */
export function codeReceivedNotice({ code }: { code: string }): Notice<'review'> {
  return notice('review', `${code} is your code now`, [
    `We moved the code ${code} to your account, with any launch sign-ups that came in with it. It’s the one you share from now on.`,
    'If you had another code before, it keeps working, and its sales still count for you.',
    MISTAKE,
  ]);
}

/** They count as the inviter of a streamer from now on (36.10). */
export function referralGivenNotice(): Notice<'review'> {
  return notice('review', 'You invited one more streamer', [
    `We corrected who invited a streamer: it was you. When someone buys with their code, we pay you ${formatShare(terms.referral_bps)} of that sale after sales tax and card fees. It never comes out of what they earn.`,
    'Your dashboard counts them among the streamers you invited.',
    MISTAKE,
  ]);
}

/** Somebody else invited a streamer whom we had put down as theirs (36.10). */
export function referralTakenNotice({ origin }: { origin: string }): Notice<'review'> {
  return notice('review', 'One streamer fewer counts as invited by you', [
    'We corrected who invited a streamer: we had put you down, and it was someone else.',
    'What you’ve earned stays as it is. That streamer’s sales pay you no referral share.',
    objection(origin),
  ]);
}

/** What showed that two accounts are one person's (36.20), or that they said so themselves (4.10). */
export type OnePerson =
  'bank_account' | 'card' | 'bank_account_alike' | 'payout_name' | 'device' | 'ip' | 'told';

const SHOWN_BY: Readonly<Record<Exclude<OnePerson, 'told'>, string>> = {
  bank_account: 'Both accounts are paid to the same bank account.',
  card: 'The same card was used on both accounts.',
  bank_account_alike:
    'The bank accounts that both are paid to are in the same country and end in the same digits.',
  payout_name: 'Both accounts are paid under the same name.',
  device: 'Both accounts were used on the same device.',
  ip: 'Both accounts were used from the same internet address.',
};

/** A founder decided that they invited themselves (36.24): what that means, and why. */
export function referralVoidedNotice(voided: { by: OnePerson; origin: string }): Notice<'review'> {
  const { by, origin } = voided;
  return notice('review', 'Your referral share from one account has ended', [
    by === 'told'
      ? 'You told us that an account you invited is your own second account.'
      : `We looked at you and a streamer you invited, and we decided that you’re one person. ${SHOWN_BY[by]}`,
    'A referral share is for inviting someone else (Creator Terms 36.19). So we keep the shares from that account that are still on hold, and its later sales pay you none. The commission that you earn with your own code isn’t affected.',
    by === 'told' ? MISTAKE : objection(origin),
  ]);
}

/** They could explain what we had asked them about (36.24), and the shares that were held are theirs. */
export function referralReleasedNotice({
  common,
}: {
  /** What both accounts have in common: "device", "payout name". */
  common: readonly string[];
}): Notice<'review'> {
  return notice('review', 'Your referral shares are no longer on hold', [
    `We asked you why your account and that of a streamer you invited have the same ${inCommon(common)}. We looked at it, and you’re two different people.`,
    'So the referral shares that were on hold are yours. Those whose refund window is over go out with your next payout, and the same match won’t hold them again.',
  ]);
}

/** The sales that a notice is about: `whichSales` names them, and how many they are. */
export interface NamedSales {
  which: string;
  count: number | string;
  /** What they pay if they count: `whatTheyPay`. */
  pays: string;
}

/** Names sales as their streamer knows them. `back`: the money for one went back to its buyer. */
export function nameSales(
  sales: readonly { game: string; paidAt: Date; back?: boolean }[],
): NamedSales {
  const named = sales.map(({ game, paidAt, back = false }) => ({
    ...{ game, day: noticeDay(paidAt), at: paidAt.getTime(), back },
  }));
  return { which: whichSales(named), count: named.length, pays: whatTheyPay(named) };
}

/** Sales that we had kept from them, and that count after all (8.4, 28.4). */
export function salesCreditedNotice({ which, count, pays }: NamedSales): Notice<'review'> {
  const one = count === 1;
  return notice(
    'review',
    one ? 'A sale counts for you after all' : `${count} sales count for you after all`,
    [
      `We had kept back your commission on ${which}. We looked again, and we were wrong. We’re sorry for the trouble.`,
      pays,
    ],
  );
}

/** Why a sale earns nothing after all (8.2, 8.6), in words that say nothing about the buyer. */
export type NoSale = 'stolen_card' | 'software' | 'paid_buyer' | 'own_purchase';

const NO_SALE: Readonly<Record<NoSale, readonly [one: string, several: string]>> = {
  stolen_card: ['It was paid with a stolen card', 'They were paid with stolen cards'],
  software: ['It was made by software', 'They were made by software'],
  paid_buyer: [
    'Whoever bought it was paid to do so, or got the money back from somebody',
    'Whoever bought them was paid to do so, or got the money back from somebody',
  ],
  own_purchase: ['We count it as your own purchase', 'We count them as your own purchases'],
};

/** Sales whose commission a founder took back (8.3, 8.6, 27.13). */
export function salesTakenBackNotice(
  taken: NamedSales & { why: NoSale; origin: string },
): Notice<'review'> {
  const { which, count, why, origin } = taken;
  const one = count === 1;
  const clause = why === 'own_purchase' ? '8.2' : '8.6';
  return notice(
    'review',
    one ? 'We took back the commission on a sale' : `We took back the commission on ${count} sales`,
    [
      `We took back your commission on ${which}. ${NO_SALE[why][one ? 0 : 1]}, and orders like that earn no commission (Creator Terms ${clause}).`,
      'What we had already paid you comes off your next payout. We never take money from your bank.',
      objection(origin),
    ],
  );
}
