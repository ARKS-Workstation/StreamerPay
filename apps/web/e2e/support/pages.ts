import { randomInt } from 'node:crypto';

import { expect, type Browser, type Page } from '@playwright/test';
import { SIGN_IN_CODE_TRIES } from '@sp/config';
import {
  agreeToTerms,
  approveBankAnswer,
  bankAnswers,
  giveReviewCopy,
  issueConsoleInvite,
  issueCreatorCode,
  MILESTONES,
  openQueueItem,
  saveBankDraft,
  signInCreator,
  takeBackReviewCopy,
  takeDownPagePart,
} from '@sp/db';
import { seedOrder } from '@sp/db/fixtures';
import { holdNotice, termsNotice, warningNotice } from '@sp/emails';
import type { Sql } from 'postgres';

import { creatorTermsVersion } from '../../lib/creator-terms';
import { askedLink, stopMail, tellWith } from './account-news';
import { addStream, addVideo, connectYouTube } from './content';
import { publish, streams, unlockInvites } from './creator';
import { picturedSales } from './creator-sales';
import { creatorsWithHistory } from './creators';
import { asFounder, e2eState, signedIn, withAdmin } from './db';
import { picturedDisputes } from './disputes';
import { askForCode, emailCodeField, wrongCodeFor } from './email-code';
import {
  codeField,
  giveCopy,
  openUntil,
  startGame,
  typeCode,
  whileOnSale,
  whilePaused,
  withBuilds,
} from './game';
import { prepareLaunch, undoLaunch } from './launch';
import { checkedMoney, uncheckMoney } from './money-checks';
import { leadWithHistory } from './leads';
import { ASKED } from './mock-claude';
import { enoughSales, firstSales, paidSales, recapped } from './money';
import { signupLink } from './notify';
import { changesBank, earnedSomething } from './payout-details';
import { payoutMonths } from './payouts';
import { personWithHistory } from './people';
import { proves, sellersGone, sellersLive } from './perks';
import { beforeRefund, orderToRefund, REFUND_STEPS, refundUntil, type RefundStep } from './refunds';
import { addReleases, releasesInEveryState, removeReleases } from './releases';
import { askDraft, endDraft, openReplyItem, storeLeadReply } from './replies';
import { REPLIES_READ } from './replies-read';
import { OUR_SITE } from './server-env';
import type { UnsubscribeAddress } from './state';
import { personWithGames, supportBuyer, writeToSupport } from './support';

/**
 * Every page built so far, in each state that looks different, and how to open it. Both the
 * screenshots (`visual.e2e.ts`) and the checklist (`checklist.e2e.ts`) go through this list, so a
 * page added here gets both. The component gallery covers every component in every state.
 */
export interface PageState {
  name: string;
  path: string;
  /** Signed in as the seeded founder (the console). */
  founder?: boolean;
  /** Signed in as a creator who is at this step of the YouTube channel check. */
  channelCheck?: ChannelCheckStep;
  /**
   * Signed in as a creator with a code, who has or has not agreed to the terms (T52), is live, had
   * something taken off their page, can invite others, came through an invite link, has forgotten
   * their own, or has earned something, with and without a bank account to pay it to.
   */
  creator?: Agreed | 'referred';
  /** Arrives through a fresh invite link (registration). */
  invite?: boolean;
  /** Screenshots: what changes from day to day or with a text's version, hidden from them. */
  mask?: string;
  /** Opened through this address's unsubscribe link (`?t=`). */
  unsubscribe?: UnsubscribeAddress;
  /** `/activate`, taken as far as this step. */
  activate?: ActivateStep;
  /** The review page of this step's seeded draft (`/console/messages/<id>`). */
  variantStep?: string;
  /** With a mailbox export uploaded on the Leads page, as Claude has read it. */
  repliesRead?: boolean;
  /** The page of a lead who had an email, wrote back and got an answer (`/console/leads/<id>`). */
  lead?: boolean;
  /**
   * The page of a creator who was a lead at another address, which our emails do not reach any more
   * (`/console/messages/people/<id>`); `games`: of somebody with three copies, one of which we plan
   * to end.
   */
  person?: true | 'games';
  /** The page of a creator whose account stands like this (`/console/creators/<id>`). */
  account?: 'works' | 'suspended' | 'fresh';
  /** Of that page, the sales of one kind (`/console/creators/<id>/sales`). */
  sales?: 'credited' | 'nobody';
  /** The page of a dispute that is with the bank, or waits for a founder (`/console/disputes/<id>`). */
  dispute?: 'bank' | 'yours';
  /** After the checks of the money have run on a fixed day, and found something `wrong` or nothing. */
  checked?: 'wrong' | 'well';
  /** Screenshots: only what shows without scrolling. */
  firstScreen?: boolean;
  /** A key that opens a dialog. */
  press?: string;
  /** A button that opens a dialog, by its name. */
  opens?: string;
  /** What is typed into that dialog, by the names of its fields. */
  fills?: Readonly<Record<string, string>>;
  /** Opened first, by the same visitor. */
  after?: string;
  /** Screenshots: only this part of the page, one state of it, when the rest is in another. */
  only?: string;
  /**
   * With items in the founder queue; `item` opens the refund review among them, `reply` a reply for
   * a founder alone, `answer` a question with Claude's draft of an answer, `support` a buyer whose
   * game does not work.
   */
  queue?: 'list' | 'item' | 'reply' | 'answer' | 'support';
  /** With a release in every state (`support/releases.ts`). */
  releases?: boolean;
  /** With a build in the cozy game's playtest, which people can be told of, or were. */
  playtest?: 'ready' | 'told';
  /** With proven sellers live with this game (plan 9.11). */
  sellers?: string;
  /** With the horror game ready to go on sale, or on sale for two hours. */
  launch?: 'ready' | 'out';
  /** Shown by a script, from this width: there before the image is taken. */
  ready?: { selector: string; from: number };
  /** Once the notify-me form was sent with this address and has answered. */
  signUp?: string;
  /** Opened through the link of a notify-me sign-up in this state (`?t=`). */
  notifyLink?: NotifyLinkState;
  /** Signed in long enough ago to be asked for it once more. */
  signedInAgo?: boolean;
  /** Opened through the link in an email to the new address of a creator (`?t=`). */
  newAddressLink?: boolean;
  /** Opened through the link in our email about new bank details (`?t=`). */
  bankDetailsLink?: boolean;
  /** With this game on sale. */
  onSale?: string;
  /** With its sales paused by a founder. */
  paused?: boolean;
  /** Opened again until it shows this: a founder's switch takes a few seconds to reach a page. */
  until?: string;
  /** Signed in as somebody who has an account and nothing else. */
  buyer?: boolean;
  /** Signed in as somebody who bought the horror game and may write to support. */
  asks?: boolean;
  /** Signing in with a code from an email, taken as far as this step. */
  emailSignIn?: EmailSignInStep;
  /** With the card of what this creator has unlocked: everything, or their invites alone. */
  unlocks?: 'all' | 'invites';
  /**
   * Signed in as a buyer whose order for the horror game stands like this; `ended` when we ended the
   * licence that came with it.
   */
  order?: 'created' | 'paid' | 'expired' | 'ended';
  /** Seen after so many seconds, which the page's own clock jumps over. */
  afterSeconds?: number;
  /** Signed in as somebody with a game of every kind in their library. */
  library?: boolean;
  /** With a build of the horror game to download, for both systems. */
  builds?: boolean;
  /** Signed in as a buyer of the horror game who asks for a refund, taken as far as this. */
  refund?: RefundStep;
  /** With these questions put to the assistant, one after another, and answered. */
  talk?: readonly string[];
}

/** The day of a sale that has not cleared yet, and the day that it does. */
const THIS_WEEK = '[data-sale="pending"] td:nth-child(2), [data-sale="pending"] td:nth-child(5)';

/** After a payout, the line under the payout bar says when the next batch is. */
const NEXT_BATCH = '[data-bar-facts]';

/** A text's list of sections, which marks where the reader is once its script runs (from `xl`). */
const SECTION_LIST = { selector: 'nav [aria-current="location"]', from: 1280 };

/** The horror game's page once it is on sale: the price, the Buy button and what the game needs. */
const ON_SALE = {
  path: '/games/horror',
  onSale: 'horror',
  until: '[data-buy="open"]',
  only: '[data-offer]',
} as const;

/** Buying the horror game, by a streamer's link. */
const CHECKOUT = {
  path: '/checkout/horror',
  onSale: 'horror',
  after: '/games/horror?code=MAYA',
  until: '[data-sign-in]',
} as const;

/** Its last step before the payment, for somebody who is signed in. */
const SUMMARY = { ...CHECKOUT, buyer: true, until: '[data-checkout-step="summary"]' } as const;

/** The days of the accountant's file, which are those of last month to begin with. */
const DAYS_CHOSEN = 'input[type="date"]';

/** The days in the Unlocks list: whoever signs up for these pictures does so on the day. */
const UNLOCK_DAYS = '[data-unlock] [data-when]';
const THANK_YOU = { path: '/checkout/horror/thank-you' } as const;

/** The dialog that asks for a refund. The order's ID and its deadline are others in every run. */
const REFUND = {
  path: '/library',
  opens: 'Request refund',
  mask: '[data-order], [data-when]',
  firstScreen: true,
} as const;

export const PAGES: readonly PageState[] = [
  { name: 'design', path: '/dev/design' },
  { name: 'home', path: '/' },
  // With stand-in art and a trailer; the other two as they are until theirs arrives.
  { name: 'game-horror', path: '/games/horror' },
  { name: 'game-cozy', path: '/games/cozy' },
  { name: 'game-szr', path: '/games/szr' },
  // Three proven sellers are live with it.
  { name: 'game-live', path: '/games/szr', sellers: 'szr', only: '[data-live-now]' },
  // A streamer's code (7.2 Price block): applied, unknown, and another streamer's link.
  { name: 'game-code', path: '/games/horror?code=MAYA', only: '[data-price-block]' },
  { name: 'game-code-unknown', path: '/games/horror?typed=MAYAA', only: '[data-price-block]' },
  {
    name: 'game-code-other',
    after: '/games/horror?code=MAYA',
    path: '/games/horror?code=ALEX',
    only: '[data-price-block]',
  },
  // On sale, by a streamer's link; and the button (7.2) without one, for the streamer whose code
  // it is, for somebody who has bought the game, and while a founder has its sales paused.
  { name: 'game-on-sale', ...ON_SALE, path: '/games/horror?code=MAYA', only: '#game' },
  { name: 'game-buy', ...ON_SALE },
  {
    name: 'game-buy-own-code',
    ...ON_SALE,
    path: '/games/horror?code=MAYAPLAYSY',
    creator: 'agreed',
  },
  { name: 'game-buy-owned', ...ON_SALE, creator: 'told', until: '[data-buy="owned"]' },
  { name: 'game-buy-paused', ...ON_SALE, paused: true, until: '[data-buy="paused"]' },
  // A streamer's own page: their code applied, a YouTube channel without a picture, and the
  // banner while another streamer's code holds its place.
  { name: 'creator', path: '/c/maya' },
  { name: 'creator-youtube', path: '/c/alex', firstScreen: true },
  {
    name: 'creator-code-other',
    after: '/games/horror?code=ALEX',
    path: '/c/maya',
    only: '[data-code-banner]',
  },
  // As the streamer whose page it is reads it.
  {
    name: 'creator-code-own',
    path: '/c/mayaplaysy',
    creator: 'agreed',
    only: '[data-code-banner]',
  },
  // Live on Twitch, with videos.
  { name: 'creator-live', path: '/c/mayalive' },
  { name: 'creator-invite', path: '/c/alex', only: '[data-invite]' },
  // The notify-me form (7.2) once sent, and the page its email leads to.
  { name: 'notify-problem', path: '/games/cozy', only: '[data-notify]', signUp: 'viewer' },
  {
    name: 'notify-sent',
    path: '/games/cozy',
    only: '[data-notify]',
    signUp: 'viewer@example.com',
  },
  { name: 'notify-confirm', path: '/notify/confirm', notifyLink: 'waiting' },
  { name: 'notify-confirm-listed', path: '/notify/confirm', notifyLink: 'listed' },
  { name: 'notify-confirm-expired', path: '/notify/confirm', notifyLink: 'expired' },
  { name: 'join', path: '/join' },
  // Through a streamer's invite link (12.1).
  { name: 'join-referred', path: '/join?ref=mayainvitesyou' },
  { name: 'join-channel-link', path: '/join/channel', channelCheck: 'link' },
  { name: 'join-channel-code', path: '/join/channel', channelCheck: 'code' },
  // The same check for a creator who has a code from Twitch: it can wait.
  {
    name: 'join-channel-later',
    path: '/join/channel',
    creator: 'agreed',
    only: '[data-step-foot]',
  },
  { name: 'join-terms', path: '/join/terms', creator: 'new', mask: '[data-version]' },
  {
    name: 'join-terms-referred',
    path: '/join/terms',
    creator: 'referred',
    only: '[data-referred]',
  },
  {
    name: 'join-terms-changed',
    path: '/join/terms',
    creator: 'agreed before',
    mask: '[data-version]',
  },
  { name: 'activate-sign-in', path: '/activate' },
  { name: 'activate-email-code', path: '/activate', emailSignIn: 'code' },
  { name: 'activate-code', path: '/activate', activate: 'code' },
  { name: 'activate-wrong-code', path: '/activate', activate: 'wrong code' },
  { name: 'activate-approve', path: '/activate', activate: 'approve' },
  { name: 'activate-approved', path: '/activate', activate: 'approved' },
  { name: 'activate-devices', path: '/activate', activate: 'devices' },
  { name: 'checkout-email', ...CHECKOUT },
  { name: 'checkout-code', ...CHECKOUT, emailSignIn: 'code' },
  { name: 'checkout-wrong-code', ...CHECKOUT, emailSignIn: 'wrong code' },
  { name: 'checkout-code-ended', ...CHECKOUT, emailSignIn: 'ended' },
  {
    name: 'checkout-paused',
    ...CHECKOUT,
    paused: true,
    until: '[data-checkout-step="paused"]',
  },
  // Somebody who has bought the game (AT-27).
  {
    name: 'checkout-owned',
    ...CHECKOUT,
    creator: 'told',
    until: '[data-checkout-step="owned"]',
  },
  // And somebody who had, until we ended the licence (Game Licence 14).
  {
    name: 'checkout-ended',
    ...CHECKOUT,
    order: 'ended',
    until: '[data-checkout-step="ended"]',
  },
  // The last step: as it opens; with the box for the EU and the UK, and without its tick; and
  // after a card was refused on Stripe's page.
  { name: 'checkout-summary', ...SUMMARY },
  { name: 'checkout-consent', ...SUMMARY, path: '/checkout/horror?lives=eu_uk' },
  {
    name: 'checkout-consent-missing',
    ...SUMMARY,
    path: '/checkout/horror?problem=consent&lives=eu_uk',
    ready: { selector: 'input[name="consent"]:focus', from: 0 },
  },
  {
    name: 'checkout-declined',
    ...SUMMARY,
    path: '/checkout/horror?problem=declined&lives=elsewhere',
    ready: { selector: '[data-checkout-notice]:focus', from: 0 },
  },
  // Back from Stripe (7.2 Order status): while the money is confirmed, after a minute of that, once
  // the game is theirs, and when the time to pay had run out.
  { name: 'thank-you-confirming', ...THANK_YOU, order: 'created' },
  {
    name: 'thank-you-still',
    ...THANK_YOU,
    order: 'created',
    afterSeconds: 61,
    ready: { selector: '[data-checkout-step="still-confirming"]', from: 0 },
  },
  { name: 'thank-you', ...THANK_YOU, order: 'paid', builds: true },
  { name: 'thank-you-expired', ...THANK_YOU, order: 'expired' },
  // The library (7.2, 7.3): signing in to it, before the first game, and with one that can be
  // played, one on hold and one that was refunded; its devices, and taking one off.
  { name: 'library-sign-in', path: '/library' },
  { name: 'library-empty', path: '/library', buyer: true },
  { name: 'library', path: '/library', library: true, builds: true },
  { name: 'library-devices', path: '/library/devices', library: true },
  {
    name: 'library-devices-remove',
    path: '/library/devices',
    library: true,
    opens: 'Remove Office PC',
    firstScreen: true,
  },
  // Asking for a refund (7.2 Refund flow): each answer in its dialog, telling us what is wrong, and
  // the library while a person decides.
  { name: 'library-refund', ...REFUND, refund: 'offered' },
  { name: 'library-refund-approved', ...REFUND, refund: 'approved' },
  { name: 'library-refund-sync', ...REFUND, refund: 'sync' },
  { name: 'library-refund-declined', ...REFUND, refund: 'declined' },
  { name: 'library-refund-telling', ...REFUND, refund: 'telling' },
  { name: 'library-refund-requested', path: '/library', refund: 'requested' },
  { name: 'dashboard-home', path: '/dashboard', creator: 'agreed', mask: UNLOCK_DAYS },
  // The card of a milestone, alone and with others (6.2, 7.2).
  {
    name: 'dashboard-milestone',
    path: '/dashboard',
    creator: 'invites',
    unlocks: 'invites',
    mask: UNLOCK_DAYS,
    firstScreen: true,
  },
  {
    name: 'dashboard-milestones',
    path: '/dashboard',
    creator: 'invites',
    unlocks: 'all',
    only: '[data-milestone-card]',
  },
  {
    name: 'dashboard-controls',
    path: '/dashboard',
    creator: 'agreed',
    press: '?',
    firstScreen: true,
  },
  // The cards for missing links (10.4): of a video being looked at again, of one, and of a stream.
  { name: 'dashboard-fix-links', path: '/dashboard', creator: 'missing links', only: '[data-fix]' },
  // Seen live on Twitch, which turns streamer-safe mode on (8.1). One of her videos is taken down
  // (`creatorPages`), and the note about it says no more than that it is there.
  { name: 'dashboard-live', path: '/dashboard', creator: 'live', firstScreen: true },
  {
    name: 'dashboard-page-notice',
    path: '/dashboard',
    creator: 'reported',
    only: '[data-page-link]',
  },
  { name: 'dashboard-money', path: '/dashboard/money', creator: 'agreed' },
  // A sale in every state, before and after the first payout (plan 5.6), and what of it a stream may
  // show (8.1); then while the books are being read, and when they cannot be.
  {
    name: 'dashboard-money-first',
    path: '/dashboard/money',
    creator: 'first sales',
    mask: THIS_WEEK,
  },
  { name: 'dashboard-money-paid', path: '/dashboard/money', creator: 'paid', mask: NEXT_BATCH },
  {
    name: 'dashboard-payout-bar',
    path: '/dashboard/money',
    creator: 'enough',
    only: '[data-payout-bar]',
    mask: '[data-bar-label]',
  },
  { name: 'dashboard-money-live', path: '/dashboard/money', creator: 'live', mask: THIS_WEEK },
  { name: 'dashboard-money-loading', path: '/dashboard/money/dev', creator: 'agreed' },
  { name: 'dashboard-money-error', path: '/dashboard/money/dev?fail', creator: 'agreed' },
  { name: 'dashboard-home-money', path: '/dashboard', creator: 'paid', mask: NEXT_BATCH },
  { name: 'dashboard-content', path: '/dashboard/content', creator: 'agreed' },
  // Every kind of row (9.4), and the way to add a video.
  { name: 'dashboard-content-list', path: '/dashboard/content', creator: 'content' },
  {
    name: 'dashboard-youtube-dropped',
    path: '/dashboard',
    creator: 'dropped',
    only: '[data-youtube-dropped]',
  },
  { name: 'dashboard-tools', path: '/dashboard/tools', creator: 'agreed' },
  // The perks of a proven seller (9.11): open, and without the full tier.
  {
    name: 'dashboard-tools-perks',
    path: '/dashboard/tools',
    creator: 'proven',
    only: '[data-perks]',
  },
  {
    name: 'dashboard-tools-perks-limited',
    path: '/dashboard/tools',
    creator: 'proven, limited',
    only: '[data-perks]',
  },
  { name: 'dashboard-invite', path: '/dashboard/invite', creator: 'agreed' },
  { name: 'dashboard-invite-open', path: '/dashboard/invite', creator: 'invites' },
  // The recap of the last stream, on Home and on its row (plan 9.10).
  { name: 'dashboard-recap', path: '/dashboard', creator: 'recaps', only: '[data-recap]' },
  {
    name: 'dashboard-content-recap',
    path: '/dashboard/content',
    creator: 'recaps',
    only: '[data-content]:first-child',
    mask: 'time',
  },
  // The offer of a call with a founder, for a creator whom many follow (plan 9.1, P35).
  {
    name: 'dashboard-call-offer',
    path: '/dashboard',
    creator: 'invites',
    only: '[data-call-card]',
  },
  {
    name: 'dashboard-invite-earning',
    path: '/dashboard/invite',
    creator: 'paid',
    only: '[data-invite-card]',
  },
  {
    name: 'dashboard-settings',
    path: '/dashboard/settings',
    creator: 'agreed',
    mask: '[data-version]',
  },
  // What we told a creator about their account, once our emails to them had bounced.
  { name: 'dashboard-notices', path: '/dashboard/notices', creator: 'told' },
  { name: 'dashboard-news', path: '/dashboard/money', creator: 'stopped', firstScreen: true },
  {
    name: 'dashboard-settings-stopped',
    path: '/dashboard/settings',
    creator: 'stopped',
    only: '#emails',
  },
  { name: 'dashboard-new-address', path: '/dashboard/settings/email', creator: 'stopped' },
  {
    name: 'dashboard-new-address-sign-in',
    path: '/dashboard/settings/email',
    creator: 'stopped',
    signedInAgo: true,
  },
  {
    name: 'dashboard-new-address-link',
    path: '/dashboard/settings/email',
    creator: 'stopped',
    newAddressLink: true,
  },
  { name: 'dashboard-bank-details', path: '/dashboard/settings/payout-details', creator: 'earns' },
  {
    name: 'dashboard-bank-details-change',
    path: '/dashboard/settings/payout-details',
    creator: 'is paid',
  },
  {
    name: 'dashboard-bank-details-link',
    path: '/dashboard/settings/payout-details',
    creator: 'is paid',
    bankDetailsLink: true,
  },
  {
    name: 'dashboard-settings-bank-details',
    path: '/dashboard/settings',
    creator: 'is paid',
    only: '#payout-details',
    // Until when its link works.
    mask: '[data-payout-details="waiting"]',
  },
  {
    name: 'dashboard-delete-account',
    path: '/dashboard/settings',
    creator: 'agreed',
    mask: '[data-version]',
    opens: 'Delete account',
    firstScreen: true,
  },
  // With a game of their own, they can close the creator side alone.
  {
    name: 'dashboard-close-account',
    path: '/dashboard/settings',
    creator: 'told',
    only: '#close-account',
  },
  { name: 'goodbye', path: '/goodbye' },
  { name: 'account-sign-in', path: '/account' },
  { name: 'account', path: '/account', asks: true },
  {
    name: 'account-delete',
    path: '/account',
    asks: true,
    opens: 'Delete account',
    firstScreen: true,
  },
  // A streamer reads in their dashboard what becomes of their code and their money.
  { name: 'account-creator', path: '/account', creator: 'agreed', only: '#close-account' },
  { name: 'goodbye-buyer', path: '/goodbye?closed=buyer' },
  { name: 'terms', path: '/terms' },
  // The longest text, as far down as one screen: its whole length would change with each edit.
  {
    name: 'terms-creator',
    path: '/terms/creator',
    firstScreen: true,
    ready: SECTION_LIST,
  },
  { name: 'disclosure', path: '/disclosure', ready: SECTION_LIST },
  { name: 'help', path: '/help' },
  { name: 'help-search', path: '/help?q=money+back' },
  { name: 'help-nothing-found', path: '/help?q=xyzzy', firstScreen: true },
  { name: 'help-refunds', path: '/help/refunds', ready: SECTION_LIST },
  { name: 'help-requirements', path: '/help/system-requirements', ready: SECTION_LIST },
  {
    ...{ name: 'assistant', path: '/help', asks: true, opens: 'Ask the assistant' },
    ...{ firstScreen: true, talk: [] },
  },
  {
    ...{ name: 'assistant-talk', path: '/help', asks: true, opens: 'Ask the assistant' },
    ...{ firstScreen: true, talk: [ASKED.refund, ASKED.unknown] },
  },
  { name: 'assistant-sign-in', path: '/help/ask' },
  { name: 'contact-sign-in', path: '/help/contact/not-working' },
  { name: 'contact-form', path: '/help/contact/not-working', asks: true },
  { name: 'contact-sent', path: '/help/contact?sent=K7Q2MD', asks: true },
  { name: 'about', path: '/about' },
  { name: 'contact', path: '/contact' },
  { name: 'public', path: '/dev/public' },
  { name: 'dashboard', path: '/dashboard/dev' },
  { name: 'console', path: '/console/dev', founder: true },
  { name: 'console-sign-in', path: '/console/sign-in' },
  { name: 'console-register', path: '/console/register', invite: true },
  { name: 'console-payouts', path: '/console/payouts', founder: true, mask: '[data-next]' },
  {
    name: 'console-payouts-approve',
    path: '/console/payouts',
    founder: true,
    mask: '[data-next]',
    opens: 'Approve 2 transfers',
    firstScreen: true,
  },
  { name: 'console-payouts-exported', path: '/console/payouts/2025-04', founder: true },
  {
    name: 'console-payouts-failed',
    path: '/console/payouts/2025-04',
    founder: true,
    opens: 'Failed for sam_in_the_dark',
    firstScreen: true,
  },
  {
    name: 'console-payouts-arrived',
    path: '/console/payouts/2025-04',
    founder: true,
    opens: 'It arrived for kimono',
    firstScreen: true,
  },
  {
    name: 'console-reconciliation',
    path: '/console/reconciliation',
    founder: true,
    mask: DAYS_CHOSEN,
    checked: 'wrong',
  },
  {
    name: 'console-reconciliation-well',
    path: '/console/reconciliation',
    founder: true,
    mask: DAYS_CHOSEN,
    checked: 'well',
  },
  // The command palette with the console's pages, and with nothing found; and the list of keys. Over a
  // page that no other check changes.
  {
    name: 'console-palette',
    path: '/console/settings',
    founder: true,
    press: 'Control+k',
    firstScreen: true,
  },
  {
    name: 'console-palette-none',
    path: '/console/settings',
    founder: true,
    press: 'Control+k',
    fills: { 'Search the console': 'zzzz' },
    // The words that nothing was found, and no longer the dots.
    ready: { selector: '[role="dialog"] [role="status"].t-body-sm', from: 0 },
    only: '[role="dialog"]',
  },
  {
    name: 'console-controls',
    path: '/console/settings',
    founder: true,
    press: '?',
    firstScreen: true,
  },
  { name: 'console-disputes', path: '/console/disputes', founder: true },
  { name: 'console-disputes-decided', path: '/console/disputes?view=decided', founder: true },
  { name: 'console-dispute', path: '/console/disputes/', founder: true, dispute: 'bank' },
  { name: 'console-dispute-yours', path: '/console/disputes/', founder: true, dispute: 'yours' },
  { name: 'console-queue', path: '/console/queue', founder: true },
  { name: 'console-queue-list', path: '/console/queue', founder: true, queue: 'list' },
  { name: 'console-queue-item', path: '/console/queue/', founder: true, queue: 'item' },
  { name: 'console-queue-reply', path: '/console/queue/', founder: true, queue: 'reply' },
  { name: 'console-queue-answer', path: '/console/queue/', founder: true, queue: 'answer' },
  { name: 'console-queue-support', path: '/console/queue/', founder: true, queue: 'support' },
  { name: 'console-account', path: '/console/account', founder: true, mask: 'td' },
  { name: 'console-switches', path: '/console/switches', founder: true, mask: '[data-changed]' },
  { name: 'console-games', path: '/console/games', founder: true },
  { name: 'console-copies', path: '/console/games/copies', founder: true },
  {
    name: 'console-copies-tell',
    path: '/console/games/copies',
    founder: true,
    playtest: 'ready',
    opens: 'Send the invitations: Cozy platformer',
    firstScreen: true,
  },
  {
    name: 'console-copies-told',
    path: '/console/games/copies',
    founder: true,
    playtest: 'told',
    only: '[data-copies="cozy"]',
  },
  { name: 'console-launches', path: '/console/games/launches', founder: true, launch: 'ready' },
  {
    name: 'console-launches-ask',
    path: '/console/games/launches',
    founder: true,
    launch: 'ready',
    opens: 'Put on sale: Horror game',
    firstScreen: true,
  },
  {
    name: 'console-launches-out',
    path: '/console/games/launches',
    founder: true,
    launch: 'out',
    only: '[data-launch="horror"]',
    mask: '[data-when]',
  },
  {
    name: 'console-reported',
    path: '/console/creators/pages?page=mayalive',
    founder: true,
  },
  // With made-up figures: the real ones hold what other checks put into the database.
  { name: 'console-metrics', path: '/console/dev/metrics', founder: true },
  { name: 'console-metrics-activation', path: '/console/dev/metrics?of=activation', founder: true },
  { name: 'console-metrics-invites', path: '/console/dev/metrics?of=invites', founder: true },
  { name: 'console-releases', path: '/console/releases', founder: true },
  { name: 'console-releases-list', path: '/console/releases', founder: true, releases: true },
  {
    name: 'console-releases-publish',
    path: '/console/releases',
    founder: true,
    releases: true,
    opens: 'Publish Cozy platformer 1.4.0 for Windows, stable',
    firstScreen: true,
  },
  {
    name: 'console-releases-change',
    path: '/console/releases',
    founder: true,
    releases: true,
    opens: 'Change Horror game for Windows, stable',
    firstScreen: true,
    // The command names the key of this run.
    mask: '[data-copy-block] p',
  },
  { name: 'console-settings', path: '/console/settings', founder: true },
  // An empty search: what the log holds depends on what ran before.
  { name: 'console-audit', path: '/console/audit-log?q=nothing-matches', founder: true },
  {
    name: 'console-messages',
    path: '/console/messages',
    founder: true,
    // With a question that waits for an answer.
    queue: 'list',
    mask: '[data-when], [data-terms]',
  },
  { name: 'console-person', path: '/console/messages/people/', founder: true, person: true },
  {
    name: 'console-person-games',
    path: '/console/messages/people/',
    founder: true,
    person: 'games',
    only: 'section[aria-labelledby="games"]',
  },
  {
    name: 'console-person-licence',
    path: '/console/messages/people/',
    founder: true,
    person: 'games',
    opens: 'Pause the copy',
    fills: { 'What we think happened': 'It was uploaded again on October 4.', 'Signed by': 'Alex' },
    firstScreen: true,
  },
  {
    name: 'console-person-delete',
    path: '/console/messages/people/',
    founder: true,
    person: 'games',
    opens: 'Delete account',
    firstScreen: true,
  },
  {
    name: 'console-answers',
    path: '/console/messages/answers',
    founder: true,
    mask: '[data-when]',
  },
  // While there are new terms to announce, and once they are: the text on the site is a draft.
  { name: 'console-terms', path: '/console/dev/terms?state=ready', founder: true },
  { name: 'console-terms-announced', path: '/console/dev/terms?state=announced', founder: true },
  // A new Privacy Policy, and a game that moves to another company (M2.42).
  { name: 'console-policy', path: '/console/dev/news?state=ready', founder: true },
  { name: 'console-transfer', path: '/console/dev/news?state=transfer', founder: true },
  {
    name: 'console-leads',
    path: '/console/leads',
    founder: true,
    mask: '[data-when], tbody, [aria-label="Lead status"] span',
  },
  {
    name: 'console-leads-replies',
    path: '/console/leads',
    founder: true,
    repliesRead: true,
    only: 'section[aria-labelledby="replies"]',
  },
  { name: 'console-lead', path: '/console/leads/', founder: true, lead: true },
  {
    name: 'console-creators',
    path: '/console/creators',
    founder: true,
    mask: '[data-count], tbody',
    // How long the list is follows from which creators the other states need.
    firstScreen: true,
  },
  { name: 'console-creator', path: '/console/creators/', founder: true, account: 'works' },
  {
    ...{ name: 'console-creator-sales', path: '/console/creators/', founder: true },
    ...{ account: 'works', sales: 'credited' },
  },
  {
    ...{ name: 'console-creator-sales-none', path: '/console/creators/', founder: true },
    ...{ account: 'works', sales: 'nobody' },
  },
  { name: 'console-creator-case', path: '/console/creators/', founder: true, account: 'suspended' },
  {
    name: 'console-creator-review',
    path: '/console/creators/',
    founder: true,
    account: 'suspended',
    opens: 'Finish the review',
    firstScreen: true,
  },
  // The dialog alone: whoever joined lately has days on their page that move.
  {
    name: 'console-creator-inviter',
    path: '/console/creators/',
    founder: true,
    account: 'fresh',
    opens: 'Correct who invited them',
    fills: { 'Page of who invited them': 'kimplaysgames' },
    only: '[role="dialog"]',
  },
  {
    name: 'console-creator-code',
    path: '/console/creators/',
    founder: true,
    // Only a code that never sold anything can move.
    account: 'suspended',
    opens: 'Move NOURSTREAMS to another creator',
    fills: { 'Page of who gets it': 'leaatnight' },
    firstScreen: true,
  },
  {
    name: 'console-variant',
    path: '/console/messages/',
    founder: true,
    mask: '[data-when]',
    variantStep: 'e1',
  },
  { name: '404', path: '/no-such-page' },
  // A page that fails, in each of the three layouts.
  { name: '500', path: '/dev/public?fail' },
  { name: 'dashboard-500', path: '/dashboard/dev?fail' },
  { name: 'console-500', path: '/console/dev?fail', founder: true },
  { name: 'unsubscribe', path: '/unsubscribe', unsubscribe: 'visitor' },
  {
    name: 'unsubscribe-preferences',
    path: '/unsubscribe/preferences',
    unsubscribe: 'unsubscribed',
  },
];

/** All of them, or with UI_PART=2/3 the second of every three, so that CI looks at them side by side. */
export const PAGES_HERE = ((): readonly PageState[] => {
  const [part = 1, parts = 1] = (process.env.UI_PART || '1/1').split('/').map(Number);
  return PAGES.filter((_, i) => i % parts === part - 1);
})();

type ChannelCheckStep = 'link' | 'code';

type ActivateStep = 'code' | 'wrong code' | 'approve' | 'approved' | 'devices';

/** A code went out; a wrong one was typed; it has no tries left. */
type EmailSignInStep = 'code' | 'wrong code' | 'ended';

/** Where a notify-me sign-up's link stands: its button to press, pressed, or too old. */
type NotifyLinkState = 'waiting' | 'listed' | 'expired';

/**
 * Whether a creator has agreed to the Creator Terms: not yet, to an old version, to this one. The
 * rest have agreed: one is live, something of the next one's page was taken down, one has read what
 * we told them, one has a notice to read and an address that our emails do not reach, the invites
 * of one are unlocked (T49) and many follow them, one's link is missing on two videos and a stream,
 * one has streams and videos of every kind, we dropped the YouTube channel of one, one has their
 * first sales, one was paid, one has enough for a payout, one has recaps of their streams, and the last
 * two have earned something: we know the bank account of one of them, who has just given us another.
 */
const AGREED = [
  'new',
  'agreed before',
  'agreed',
  'live',
  'reported',
  'told',
  'stopped',
  'invites',
  'missing links',
  'content',
  'dropped',
  'first sales',
  'paid',
  'enough',
  'proven',
  'proven, limited',
  'recaps',
  'earns',
  'is paid',
] as const;
type Agreed = (typeof AGREED)[number];

/** From Twitch, with the code MAYAPLAYS or a variant of it (one name, one code). */
async function creatorWho(sql: Sql, agreed: Agreed): Promise<string> {
  const { name, twitchId } = {
    new: { name: 'mayaplays', twitchId: '900000001' },
    'agreed before': { name: 'mayaplayst', twitchId: '900000002' },
    agreed: { name: 'mayaplaysy', twitchId: '900000003' },
    live: { name: 'mayalive', twitchId: '900000004' },
    reported: { name: 'mayareported', twitchId: '900000005' },
    told: { name: 'mayatold', twitchId: '900000006' },
    stopped: { name: 'mayastopped', twitchId: '900000007' },
    invites: { name: 'mayainvites', twitchId: '900000010' },
    'missing links': { name: 'mayaforgets', twitchId: '900000011' },
    content: { name: 'mayastreams', twitchId: '900000012' },
    dropped: { name: 'mayareturns', twitchId: '900000013' },
    'first sales': { name: 'mayasells', twitchId: '900000014' },
    paid: { name: 'mayaearns', twitchId: '900000015' },
    enough: { name: 'mayareaches', twitchId: '900000016' },
    proven: { name: 'mayaproves', twitchId: '900000017' },
    'proven, limited': { name: 'mayaprovest', twitchId: '900000018' },
    recaps: { name: 'mayarecaps', twitchId: '900000032' },
    earns: { name: 'mayaowed', twitchId: '900000031' },
    'is paid': { name: 'mayabanks', twitchId: '900000033' },
  }[agreed];
  const email = `visual.${name}@example.test`;
  const [user] = await sql<{ id: string }[]>`
    INSERT INTO users (email, email_normalized) VALUES (${email}, ${email})
    ON CONFLICT (email_normalized) WHERE deleted_at IS NULL DO UPDATE SET email = EXCLUDED.email
    RETURNING id
  `;
  const userId = user?.id ?? '';
  await sql`
    INSERT INTO creators (user_id, handle) VALUES (${userId}, ${name}) ON CONFLICT DO NOTHING
  `;
  const [creator] = await sql<{ id: string }[]>`
    SELECT id FROM creators WHERE user_id = ${userId}
  `;
  await sql`
    INSERT INTO channels (creator_id, platform, platform_channel_id, display_name, login,
                          verified_via)
    VALUES (${creator?.id ?? ''}, 'twitch', ${twitchId}, ${name}, ${name}, 'oauth')
    ON CONFLICT DO NOTHING
  `;
  const now = new Date();
  const { code } = await issueCreatorCode(sql, {
    creatorId: creator?.id ?? '',
    channelName: name,
    platform: 'twitch',
    now,
  });
  if (agreed !== 'new') {
    const version = agreed === 'agreed before' ? '0.0.1' : creatorTermsVersion();
    // Settings shows this day: always the same, and with its year.
    const day = new Date('2025-01-12T12:00:00Z');
    await agreeToTerms(sql, { userId, document: 'creator', version, now: day });
  }
  if (agreed === 'live') {
    await sql`
      INSERT INTO live_status (creator_id, platform, is_live, since)
      VALUES (${creator?.id ?? ''}, 'twitch', true, now()) ON CONFLICT DO NOTHING
    `;
  }
  if (agreed === 'told' || agreed === 'stopped') await tellThem(sql, agreed, creator?.id ?? '');
  if (agreed === 'invites' || agreed === 'paid') {
    await sql`UPDATE creators SET invite_unlocked_at = ${now} WHERE id = ${creator?.id ?? ''}`;
    await sql`
      INSERT INTO funnel_events (subject_id, event, occurred_at, source)
      VALUES (${creator?.id ?? ''}, 'creator.link_live', ${now}, 'visit_logger') ON CONFLICT DO NOTHING
    `;
  }
  if (agreed === 'invites') {
    await sql`UPDATE creators SET tier = 'full' WHERE id = ${creator?.id ?? ''}`;
    await sql`
      UPDATE channels SET followers = 1240, followers_at = ${now}
      WHERE creator_id = ${creator?.id ?? ''}
    `;
  }
  const seller = { creatorId: creator?.id ?? '', code };
  if (agreed === 'first sales' || agreed === 'live') await firstSales(sql, seller);
  if (agreed === 'enough') await enoughSales(sql, seller);
  if (agreed === 'proven') await proves(sql, seller.creatorId);
  if (agreed === 'proven, limited') await proves(sql, seller.creatorId, { tier: 'limited' });
  if (agreed === 'recaps') await recapped(sql, seller);
  // Months before those of `payoutMonths`: the console's payouts page shows its newest batch.
  if (agreed === 'paid') await paidSales(sql, seller, ['2025-02-01', '2025-03-01']);
  if (agreed === 'missing links') {
    const content = { creatorId: creator?.id ?? '', link: 'missing' } as const;
    const video = { ...content, id: 'n1ghtSh1ftA', title: 'NIGHT SHIFT: the attic, all endings' };
    await addVideo(sql, { ...video, hoursAgo: 1 });
    await sql`UPDATE videos SET links_due_at = now() WHERE platform_video_id = ${video.id}`;
    const long = `Night one ${'with the lights off '.repeat(4)}(no commentary)`;
    await addVideo(sql, { ...content, id: 'n1ghtSh1ftB', title: long, hoursAgo: 2 });
    await addStream(sql, { ...content, id: '41728360552', title: 'Blind run, lights off' });
  }
  if (agreed === 'content') await everyKind(sql, creator?.id ?? '');
  if (agreed === 'dropped') {
    await sql`UPDATE creators SET youtube_dropped_at = ${now} WHERE id = ${creator?.id ?? ''}`;
  }
  return userId;
}

/** Somebody who came through Maya's invite link (plan 12.1), and has not agreed to the terms. */
async function cameThroughInvite(): Promise<string> {
  const now = new Date();
  /** As a sign-in with Twitch leaves them: found again on a server kept between local runs. */
  const signsIn = (login: string, displayName: string, subject: string, inviterId: string | null) =>
    withAdmin((sql) =>
      signInCreator(sql, {
        provider: 'twitch',
        subject,
        email: `visual.${login}@example.test`,
        scopes: [],
        channel: { platform: 'twitch', platformChannelId: subject, displayName, name: login },
        lead: null,
        inviterId,
        signupsOpen: true,
        now,
      }),
    );
  const { userId, creatorId } = await signsIn('mayainvitesyou', 'Maya Plays', '900000008', null);
  await withAdmin(async (sql) => {
    const version = creatorTermsVersion();
    await agreeToTerms(sql, { userId, document: 'creator', version, now });
  });
  await unlockInvites({ creatorId });
  return (await signsIn('leoplays', 'LeoPlays', '900000009', creatorId)).userId;
}

/** A stream and a video of every kind that the Content page tells apart, on days that stay. */
async function everyKind(sql: Sql, creatorId: string): Promise<void> {
  await connectYouTube(sql, creatorId);
  const on = (day: string) => ({ creatorId, at: new Date(`${day}T18:00:00Z`) });
  const long = `Night one ${'with the lights off '.repeat(6)}(no commentary)`;
  const live = { title: 'Blind run, lights off', link: 'unknown', live: true } as const;
  await addStream(sql, { ...on('2025-09-14'), ...live, id: '41728360561' });
  const title = 'NIGHT SHIFT: the attic, all endings';
  await addVideo(sql, { ...on('2025-09-12'), id: 'n1ghtSh1ftC', title, link: 'missing' });
  await addVideo(sql, { ...on('2025-09-10'), id: 'n1ghtSh1ftD', title: long, link: 'ok' });
  const short = { title: 'The door at 0:12', link: 'unknown', short: true } as const;
  await addVideo(sql, { ...on('2025-09-08'), ...short, id: 'n1ghtSh1ftE' });
  const quiet = { title: null, link: 'missing', game: 'cozy' } as const;
  await addStream(sql, { ...on('2025-09-05'), ...quiet, id: '41728360562' });
  // Its picture is gone, and it does not say which of our games it is about.
  const list = { title: 'Six hours of driving', link: 'unknown', game: null } as const;
  await addVideo(sql, { ...on('2025-09-01'), ...list, id: 'goneSh1ftFG' });
}

/**
 * What the creator who is live has on their own page (plan 9.9): a channel with a picture, a stream
 * and videos. One of the videos is taken down, and so is another creator's whole page (Creator
 * Terms 24.5).
 */
async function creatorPages(live: string): Promise<void> {
  const creatorId = await withAdmin(async (sql) => {
    const [creator] = await sql<{ id: string }[]>`SELECT id FROM creators WHERE user_id = ${live}`;
    const id = creator?.id ?? '';
    await sql`
      UPDATE channels SET display_name = 'MayaLive',
                          avatar_url = ${`${e2eState().assetsOrigin}/creators/maya.png`}
      WHERE creator_id = ${id}
    `;
    await sql`DELETE FROM streams WHERE creator_id = ${id}`;
    await sql`DELETE FROM page_takedowns`;
    return id;
  });
  await streams({ creatorId }, 'horror');
  const long = 'Night 3: I went back for the lantern, and I should not have done that';
  await publish({ creatorId }, [
    { id: 'visual_night_3', title: long, game: 'horror', day: '2025-09-14' },
    { id: 'visual_music', title: 'Night 2, with music', game: 'horror', day: '2025-09-12' },
    { id: 'visual_first', title: 'First look', game: 'cozy', day: '2025-09-05' },
    { id: 'visual_live', title: 'Six hours of driving', game: null, day: '2025-09-01' },
  ]);
  const by = (reason: string, day: string) => ({
    founderId: e2eState().founderUserId,
    reason,
    now: new Date(`${day}T10:00:00Z`),
  });
  await withAdmin(async (sql) => {
    await takeDownPagePart(
      sql,
      { handle: 'mayalive', part: 'video', videoId: 'visual_music' },
      by('The music in it belongs to somebody else.', '2025-09-13'),
    );
    await takeDownPagePart(
      sql,
      { handle: 'mayareported', part: 'page', videoId: null },
      by('The page uses the name of another streamer, who wrote to us.', '2025-09-10'),
    );
  });
}

/** Notices on fixed days: three that were read, whose first email bounced, or one that was not. */
async function tellThem(sql: Sql, creator: 'told' | 'stopped', creatorId: string): Promise<void> {
  const [earlier] = await sql`SELECT 1 FROM account_notices WHERE creator_id = ${creatorId}`;
  if (earlier) return;
  const day = (date: string) => new Date(`${date}T10:00:00Z`);
  const hold = holdNotice({ reason: 'bank_change', since: day('2025-09-08'), origin: OUR_SITE });
  if (creator === 'stopped') {
    await tellWith(sql, creatorId, hold, day('2025-09-08'));
    return;
  }
  const problem =
    'The title of your video “Night shift, but make it cozy” doesn’t say that you earn a commission. Add the disclosure line from your Tools page.';
  const warned = await tellWith(
    sql,
    creatorId,
    warningNotice({ problem, now: day('2025-09-01'), origin: OUR_SITE }),
    day('2025-09-01'),
  );
  await tellWith(sql, creatorId, hold, day('2025-09-08'));
  const terms = termsNotice({
    startsOn: day('2025-11-01'),
    whatIsNew: 'You can give us a new email address yourself.',
    why: 'It used to take a message to us.',
    sooner: null,
    origin: OUR_SITE,
  });
  await tellWith(sql, creatorId, terms, day('2025-09-15'));
  await sql`
    UPDATE messages SET cancelled_at = ${day('2025-09-01')}, cancel_reason = 'bounce'
    WHERE id = (SELECT message_id FROM account_notices WHERE id = ${warned.id})
  `;
  await sql`
    UPDATE account_notices SET shown_at = ${day('2025-09-03')}, read_at = ${day('2025-09-16')}
    WHERE creator_id = ${creatorId}
  `;
}

/** Somebody who has just ordered the horror game, with a build of it to download. */
async function ordered(status: NonNullable<PageState['order']>): Promise<string> {
  return withAdmin(async (sql) => {
    const { id } = await account(`leo.${status}@example.com`);
    const [earlier] = await sql`SELECT 1 FROM orders WHERE buyer_user_id = ${id}`;
    if (earlier) return id;
    const order = {
      status: status === 'ended' ? 'paid' : status,
      withdrawal: { consentedAt: new Date(), version: '0.1.0-draft' },
    } as const;
    const { orderId } = await seedOrder(sql, { ...order, buyer: { userId: id } });
    if (status === 'ended') {
      await sql`
        UPDATE entitlements SET status = 'revoked', stopped = 'ended', revoked_at = now()
        WHERE order_id = ${orderId}
      `;
    }
    // It is confirmed by Stripe alone, which has no such page.
    await sql`
      UPDATE orders SET stripe_checkout_session_id = NULL WHERE id = ${orderId} AND status = 'created'
    `;
    return id;
  });
}

/**
 * Somebody who bought all three games: one is on two devices, the payment of one is in dispute, and
 * one was refunded.
 */
async function collector(): Promise<string> {
  const { id, made } = await account('iris.plays@example.com');
  if (!made) return id;
  const buyer = { userId: id };
  await withAdmin(async (sql) => {
    const { entitlementId } = await seedOrder(sql, { buyer, at: new Date('2025-09-02T10:00:00Z') });
    await seedOrder(sql, {
      ...{ buyer, game: 'cozy', status: 'disputed' },
      at: new Date('2025-09-04T10:00:00Z'),
    });
    await seedOrder(sql, {
      ...{ buyer, game: 'szr', status: 'refunded' },
      at: new Date('2025-09-08T10:00:00Z'),
    });
    await sql`
      INSERT INTO devices (entitlement_id, user_id, game_id, install_id, platform, device_name,
                           first_seen, last_seen)
      SELECT e.id, e.user_id, e.game_id, gen_random_uuid(), device.platform, device.name,
             timestamptz '2025-09-02 12:00Z', device.seen
      FROM entitlements e,
           (VALUES ('Office PC', 'windows', timestamptz '2025-09-12 18:00Z'),
                   ('MacBook', 'macos', timestamptz '2025-09-10 18:00Z')) AS device (name, platform, seen)
      WHERE e.id = ${entitlementId}
    `;
  });
  return id;
}

/** A game that somebody bought, long enough ago for its money to be settled. */
async function boughtGame(userId: string): Promise<void> {
  await withAdmin(async (sql) => {
    const [earlier] = await sql`SELECT 1 FROM orders WHERE buyer_user_id = ${userId}`;
    if (earlier) return;
    await seedOrder(sql, { buyer: { userId }, at: new Date('2025-09-02T10:00:00Z') });
  });
}

/** A creator who signed in with Google, with no channel yet, or with a check of one open. */
async function channelChecker(sql: Sql, step: ChannelCheckStep): Promise<string> {
  const email = `visual.${step}@example.test`;
  const [user] = await sql<{ id: string }[]>`
    INSERT INTO users (email, email_normalized) VALUES (${email}, ${email})
    ON CONFLICT (email_normalized) WHERE deleted_at IS NULL DO UPDATE SET email = EXCLUDED.email
    RETURNING id
  `;
  const userId = user?.id ?? '';
  await sql`
    INSERT INTO creators (user_id, handle) VALUES (${userId}, ${`visual_${step}`})
    ON CONFLICT DO NOTHING
  `;
  if (step === 'code') {
    await sql`
      INSERT INTO channel_checks (creator_id, platform_channel_id, name, display_name, code,
                                  expires_at)
      SELECT id, 'UCvisualvisualvisualvisu', 'mayaontuesdays', 'Maya on Tuesdays', 'SP-7K2Q',
             now() + interval '7 days'
      FROM creators WHERE user_id = ${userId}
      ON CONFLICT DO NOTHING
    `;
  }
  return userId;
}

/** The account with this address; a server kept between local runs has it already. */
async function account(email: string): Promise<{ id: string; made: boolean }> {
  const [made] = await withAdmin(
    (sql) => sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email})
      ON CONFLICT (email_normalized) WHERE deleted_at IS NULL DO NOTHING RETURNING id
    `,
  );
  if (made) return { id: made.id, made: true };
  const [user] = await withAdmin(
    (sql) => sql<{ id: string }[]>`SELECT id FROM users WHERE email_normalized = ${email}`,
  );
  return { id: user?.id ?? '', made: false };
}

/** Someone with a copy of the horror game, played on `devices`. */
async function player(name: string, devices: readonly string[]): Promise<string> {
  const { id, made } = await account(`visual.${name}@example.test`);
  if (made) await giveCopy(id, { devices, lastSeen: new Date('2025-09-03T12:00:00Z') });
  return id;
}

/** Signs in with a code from an email, as far as `step`. */
async function emailSignInUntil(page: Page, step: EmailSignInStep): Promise<void> {
  // One address in every picture, which may be sent five codes in 15 minutes.
  await withAdmin((sql) => sql`DELETE FROM rate_limit_hits WHERE bucket LIKE 'email_code.%'`);
  await askForCode(page, BUYER);
  if (step === 'code') return;
  if (step === 'ended')
    // Of the codes that still work: one that ended in another picture never changes again.
    await withAdmin(
      (sql) => sql`
        UPDATE sign_in_codes SET wrong_tries = ${SIGN_IN_CODE_TRIES - 1}
        WHERE email = ${BUYER} AND wrong_tries < ${SIGN_IN_CODE_TRIES - 1} AND used_at IS NULL
      `,
    );
  await page.keyboard.type(await wrongCodeFor(BUYER));
  if (step === 'ended')
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Get a new code');
  else await expect(emailCodeField(page)).toHaveAttribute('aria-invalid', 'true');
}

/** Types a code on `/activate` and presses on, as far as `step`. */
async function activateUntil(page: Page, step: ActivateStep): Promise<void> {
  await expect(codeField(page)).toBeFocused();
  if (step === 'code') return;
  if (step === 'wrong code') {
    await typeCode(page, 'WDJBMJHT');
    await expect(codeField(page)).toHaveAttribute('aria-invalid', 'true');
    return;
  }
  // One installation, so that it takes one of the places however often this runs.
  const installId = '5d1ff5bc-27e8-4e33-9d49-1d5a4f0f8a11';
  await typeCode(page, (await startGame('Maya’s PC', { installId })).code);
  const approve = page.getByRole('button', { name: 'Approve this device' });
  await expect(approve).toBeVisible();
  if (step === 'approve') return;
  await approve.click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    step === 'approved' ? 'Approved' : 'You’re on 3 devices already',
  );
}

/** Uploads a mailbox export on the Leads page. No check asks Claude: its answer stands in. */
async function readOldReplies(page: Page): Promise<void> {
  const answer = {
    ...REPLIES_READ,
    tiles: REPLIES_READ.tiles.map((t) => (t.key === 'stop' ? { ...t, count: 1 } : t)),
    stops: [{ at: 5, leadId: crypto.randomUUID(), email: 'ada@example.test' }],
    stopsTotal: 1,
  };
  await page.route('**/console/api/leads/replies', (route) => route.fulfill({ json: answer }));
  const file = { name: 'replies.mbox', mimeType: 'application/mbox', buffer: Buffer.from('x') };
  await page.getByLabel('The mailbox export').setInputFiles(file);
  await expect(page.getByRole('button', { name: /^Import 2 links/ })).toBeVisible();
}

/** The support message of the pictures: the day a founder looks is the day it was written. */
async function supportItem(): Promise<string> {
  const text =
    'It stops at the loading screen, every time I start it. The sound goes on.\n\nWindows 11, GeForce GTX 1060, 16 GB. I tried it on two computers.';
  const { itemId } = await writeToSupport(await asker(), text, {
    ...{ withDetails: true, reference: 'K7Q2MD', now: new Date('2025-09-06T09:00:00Z') },
  });
  return itemId;
}

/** Puts four items in the founder queue, opened on a fixed day; returns the three that are opened. */
async function fillQueue(): Promise<Record<'item' | 'reply' | 'answer', string>> {
  const now = new Date('2026-11-02T09:00:00Z');
  const reply = await openReplyItem(
    replies.legal,
    { why: 'It is about a legal matter', category: 'question', topics: ['legal', 'joining'] },
    now,
  );
  const answer = await openReplyItem(
    replies.question,
    { why: 'They ask a question', category: 'question', topics: ['earnings', 'payouts'] },
    now,
  );
  return withAdmin(async (sql) => {
    await openQueueItem(sql, {
      kind: 'fraud_flag',
      subject: 'code:visual',
      evidence: {
        summary: 'Eight sales in an hour through one code, from two cards',
        facts: [{ label: 'Code', value: { code: 'MAYA' } }],
      },
      now,
    });
    const refund = await openQueueItem(sql, {
      kind: 'review_refund',
      subject: 'refund:visual',
      evidence: {
        order_id: '01890a5d-ac96-774b-bcce-b302099a8057',
        game: 'The horror game',
        amount_cents: 2699,
        paid_at: '2026-10-30T20:15:00Z',
        path: 'not_working',
        minutes_played: 12,
        earlier_refunds: 0,
        flagged: false,
        message: 'It crashes on the loading screen every time.\nI tried two computers.',
        attached: [{ heading: 'System', text: 'Windows 11, 16 GB, driver 572.16' }],
      },
      now,
    });
    return { item: refund.id, reply, answer };
  });
}

/** The answer bank with one answer in use, and new wording for it that the check refuses. */
async function approveOneAnswer(): Promise<void> {
  const founder = { founderId: e2eState().founderUserId, reason: null };
  await withAdmin(async (sql) => {
    const first = (await bankAnswers(sql)).find(
      ({ question }) => question === 'How much do I earn?',
    );
    // A server kept between local runs has it already.
    if (first?.status !== 'draft') return;
    await approveBankAnswer(sql, first.id, first, founder);
    const { topic, question } = first;
    const answer = 'You get 30% of each sale after sales tax and card fees.';
    await saveBankDraft(sql, { replaces: first.id, topic, question, answer }, founder);
  });
}

/** Empties the founder queue: a server kept between local runs may hold items other checks left. */
const emptyQueue = () =>
  withAdmin((sql) => sql`DELETE FROM founder_queue_items WHERE status = 'open'`);

/** Takes away what a page's state had to itself: the other pages are without it. */
export async function closePage(page: Page, state: PageState): Promise<void> {
  await page.context().close();
  if (state.queue) await emptyQueue();
  if (state.checked) await uncheckMoney();
  if (state.releases) await removeReleases();
  if (state.playtest) await untellPlaytest();
  if (state.launch) await undoLaunch();
  if (state.sellers) await withAdmin(sellersGone);
}

/** A build that the cozy game's playtest has, words for the invitation, and since when it is told. */
async function tellPlaytest(told: boolean): Promise<void> {
  await untellPlaytest();
  await addReleases([
    {
      ...{ game: 'cozy', channel: 'playtest', version: '0.9.0', manifestSeq: 1 },
      published: '2025-09-02',
    },
  ]);
  await withAdmin(async (sql) => {
    await sql`
      INSERT INTO message_variants (step, slot, subject_template, preheader_template, body_template,
                                    signature, status, approved_by, approved_at)
      SELECT step, 3, subject_template, preheader_template, body_template, 'Ada', 'approved',
             ${e2eState().founderUserId}, now()
      FROM message_variants WHERE step = 'playtest_invite' LIMIT 1
    `;
    if (told) {
      await sql`UPDATE games SET playtest_told_at = '2025-09-03 09:00Z' WHERE slug = 'cozy'`;
    }
  });
}

async function untellPlaytest(): Promise<void> {
  await removeReleases();
  await withAdmin(async (sql) => {
    await sql`DELETE FROM message_variants WHERE step = 'playtest_invite' AND slot = 3`;
    await sql`UPDATE games SET playtest_told_at = NULL`;
  });
}

/** A playtest that runs, one that is over, and a review copy in each state (plan 9.2, T36). */
async function freeCopies(sql: Sql): Promise<void> {
  await sql`
    UPDATE games SET
      status = CASE slug WHEN 'cozy' THEN 'playtest' ELSE status END,
      playtest_ends_at = CASE slug WHEN 'cozy' THEN timestamptz '2035-03-19 18:00Z'
                                   WHEN 'szr' THEN timestamptz '2025-10-03 18:00Z' END
  `;
  const [earlier] = await sql`SELECT 1 FROM entitlements WHERE kind = 'review' LIMIT 1`;
  if (earlier) return;
  const by = (reason: string, day: string) => ({
    founderId: e2eState().founderUserId,
    reason,
    now: new Date(`${day}T10:00:00Z`),
  });
  const wrong = { email: 'crtic@paper.test', game: 'horror' };
  const { id } = await giveReviewCopy(sql, wrong, by('Launch review', '2025-09-01'));
  await takeBackReviewCopy(sql, id, by('Mistyped', '2025-09-01'));
  const used = { email: 'desk@magazine.test', game: 'szr' };
  const played = await giveReviewCopy(sql, used, by('Cover story in October', '2025-09-02'));
  await sql`
    INSERT INTO devices (entitlement_id, user_id, game_id, install_id, platform, device_name)
    SELECT e.id, e.user_id, e.game_id, gen_random_uuid(), 'windows', name
    FROM entitlements e, (VALUES ('Office PC'), ('Laptop')) AS device (name)
    WHERE e.id = ${played.id}
  `;
  const waiting = { email: 'critic@paper.test', game: 'horror' };
  await giveReviewCopy(sql, waiting, by('Launch review', '2025-09-03'));
}

let inviteToken = '';
const replies = { legal: '', question: '' };
const variantIds = new Map<string, string>();
const checkers = new Map<ChannelCheckStep, string>();
const players = { free: '', full: '' };
/** Who buys something in the pictures. */
const BUYER = 'maya.buys@example.com';
/** Who writes to support in them, always about the same order. */
const asker = () => supportBuyer('maya.asks@example.com', '0199097a-9d80-7c3e-8f21-5b7d2e4a6c10');
let buyerId = '';
/** Buyers of the horror game, by how their order stands. */
const orderers = new Map<NonNullable<PageState['order']>, string>();
let collectorId = '';
/** Buyers who ask for a refund, by how far they get. */
const refunders = new Map<RefundStep, string>();
const creators = new Map<Agreed | 'referred', string>();
const notifyLinks = new Map<NotifyLinkState, string>();
let newAddressLink = '';
let bankDetailsLink = '';
let leadId = '';
let personId = '';
let playerId = '';
let accounts: Awaited<ReturnType<typeof creatorsWithHistory>> | null = null;
let disputes: Awaited<ReturnType<typeof picturedDisputes>> | null = null;

/**
 * Makes the people, drafts, replies and links that the pages are opened with. Call it once before
 * them, in the worker that opens them: the pages share what it makes.
 */
export async function preparePages(): Promise<void> {
  await emptyQueue();
  await untellPlaytest();
  replies.legal = await storeLeadReply({
    subject: 'Re: About the revenue from your streams',
    text: 'Hi Alex,\n\nSounds good, but my lawyer wants to see a contract before I sell anything on stream. Can you send me one?\n\nMy channel is twitch.tv/maya_plays.\n\nMaya',
    classification: {
      summary: 'Wants to join, and asks for a contract that their lawyer can read first.',
      channel_urls: ['https://twitch.tv/maya_plays'],
      question_topics: ['legal', 'joining'],
      category: 'question',
      confidence: 'high',
      needs_human: true,
    },
  });
  replies.question = await storeLeadReply({
    subject: 'About the revenue from your streams',
    text: 'Hey Alex, how much would I get for a sale, and can you pay me in crypto?\n\nMaya',
    classification: {
      summary: 'Asks what they earn on a sale, and whether they can be paid in crypto.',
      channel_urls: [],
      question_topics: ['earnings', 'payouts'],
      category: 'question',
      confidence: 'high',
      needs_human: false,
    },
  });
  await askDraft(replies.question);
  await endDraft(replies.question, 'drafted', {
    text: 'You get {{creator_share}} of each sale after sales tax and card fees. On our horror game that’s about {{per_sale.horror}} a copy.\n\nWe pay by bank transfer, in US dollars.',
    missing: 'Asks to be paid in crypto.',
  });
  await approveOneAnswer();
  for (const { step, id } of await withAdmin(
    (sql) =>
      sql<{ step: string; id: string }[]>`
      SELECT DISTINCT ON (step) step, id FROM message_variants ORDER BY step, created_at
    `,
  )) {
    variantIds.set(step, id);
  }
  for (const step of ['link', 'code'] as const) {
    checkers.set(step, await withAdmin((sql) => channelChecker(sql, step)));
  }
  for (const agreed of AGREED) {
    creators.set(agreed, await withAdmin((sql) => creatorWho(sql, agreed)));
  }
  await stopMail('visual.mayastopped@example.test', 'bounce');
  const [stopped] = await withAdmin(
    (sql) => sql<{ id: string }[]>`
      SELECT id FROM creators WHERE user_id = ${creators.get('stopped') ?? ''}
    `,
  );
  newAddressLink = await askedLink(stopped?.id ?? '', 'visual.maya.new@example.test');
  for (const who of ['earns', 'is paid'] as const) {
    const creator = await earnedSomething(creators.get(who) ?? '');
    if (who === 'is paid') bankDetailsLink = await changesBank(creator);
  }
  creators.set('referred', await cameThroughInvite());
  await boughtGame(creators.get('told') ?? '');
  buyerId = (await account(BUYER)).id;
  for (const status of ['created', 'paid', 'expired', 'ended'] as const) {
    orderers.set(status, await ordered(status));
  }
  collectorId = await collector();
  for (const step of REFUND_STEPS) {
    const { id } = await account(`rosa.${step}@example.com`);
    await orderToRefund(id, step);
    refunders.set(step, id);
  }
  players.free = await player('player', []);
  players.full = await player('player.full', ['Living room', 'DESKTOP-7Q2M4XK', 'Old laptop']);
  await creatorPages(creators.get('live') ?? '');
  // The counters on the dashboard: two games with sign-ups, and one with none.
  const mine = await withAdmin(async (sql) => {
    const [row] = await sql<{ code: string }[]>`
      SELECT code FROM creator_codes c JOIN creators ON creators.id = c.creator_id
      WHERE creators.user_id = ${creators.get('agreed') ?? ''}
    `;
    await sql`
      DELETE FROM notify_signups WHERE creator_code_id IN
        (SELECT id FROM creator_codes WHERE code = ${row?.code ?? ''})
    `;
    return row?.code ?? '';
  });
  for (const game of ['horror', 'horror', 'cozy'] as const) {
    await signupLink(`fan.${randomInt(1e9)}@example.com`, { game, code: mine, confirmed: true });
  }
  // One game of each kind: found by its category, by its title, and not at all.
  await withAdmin(
    (sql) => sql`
      UPDATE games SET
        igdb_id = CASE slug WHEN 'horror' THEN 301204 END,
        twitch_category_id = CASE slug WHEN 'horror' THEN '1264310518' END,
        stream_names = CASE slug WHEN 'horror' THEN ARRAY['Night Shift Dubai', 'NSD']
                                 WHEN 'cozy' THEN ARRAY['Tiny Lanterns'] ELSE '{}' END
    `,
  );
  // An address of its own each time; the page shows its first letter only.
  const viewer = () => `viewer.${randomInt(1e9)}@example.com`;
  notifyLinks.set('waiting', await signupLink(viewer()));
  notifyLinks.set('listed', await signupLink(viewer(), { confirmed: true }));
  notifyLinks.set('expired', await signupLink(viewer(), { hoursAgo: 25 }));
  await withAdmin(freeCopies);
  await withAdmin(payoutMonths);
  // The leads page says when each lead came in: on a phone `10:37 PM` can take a line more than
  // `3:20 PM`, so the pictures always have the same hour.
  await withAdmin((sql) => sql`UPDATE leads SET created_at = timestamptz '2026-12-24 15:20Z'`);
  leadId = await leadWithHistory();
  personId = await personWithHistory();
  playerId = await personWithGames(e2eState().founderUserId);
  accounts = await creatorsWithHistory();
  await picturedSales(accounts.works);
  disputes = await picturedDisputes();
  inviteToken = (
    await withAdmin((sql) =>
      issueConsoleInvite(sql, { email: 'visual-owner@example.test', now: new Date() }),
    )
  ).token;
}

/** Lets a creator have seen the card of everything that they unlocked, but for what a state shows. */
const seeUnlocks = (userId: string, unlocks: PageState['unlocks']) =>
  withAdmin(async (sql) => {
    const seen = MILESTONES.filter((name) => unlocks !== 'all' && name !== unlocks);
    await sql`
      INSERT INTO dashboard_settings (creator_id, milestones_shown)
      SELECT id, ${seen}::text[] FROM creators WHERE user_id = ${userId}
      ON CONFLICT (creator_id) DO UPDATE SET milestones_shown = excluded.milestones_shown
    `;
  });

/**
 * Opens a page in its state, in a browser context of its own, and waits until it looks as it will
 * stay. Motion is reduced and the clock's zone fixed, so nothing moves between runs.
 */
export function openPage(
  browser: Browser,
  state: PageState,
  look: { width: number; theme: 'dark' | 'light'; touch?: boolean },
): Promise<Page> {
  const { onSale, paused, builds } = state;
  const inState = () => openInState(browser, state, look);
  const open = builds ? () => withBuilds('horror', inState) : inState;
  if (!onSale) return open();
  return whileOnSale(onSale, () => (paused ? whilePaused(onSale, open) : open()));
}

async function openInState(
  browser: Browser,
  state: PageState,
  { width, theme, touch }: { width: number; theme: 'dark' | 'light'; touch?: boolean },
): Promise<Page> {
  const options = {
    viewport: { width, height: 900 },
    ...(touch ? { hasTouch: true, isMobile: true } : {}),
    reducedMotion: 'reduce' as const,
    timezoneId: 'UTC',
    locale: 'en-US',
  };
  const cookies = { sp_theme: theme, tz: 'UTC' };
  // The console is for a signed-in founder (the seeded one, who has no passkey yet).
  const person = state.channelCheck
    ? { userId: checkers.get(state.channelCheck), method: 'google' as const }
    : state.activate
      ? {
          userId: players[state.activate === 'devices' ? 'full' : 'free'],
          method: 'google' as const,
        }
      : state.buyer || state.order || state.library || state.refund || state.asks
        ? {
            userId: state.asks
              ? (await asker()).userId
              : state.refund
                ? refunders.get(state.refund)
                : state.order
                  ? orderers.get(state.order)
                  : state.library
                    ? collectorId
                    : buyerId,
            method: 'email_code' as const,
          }
        : { userId: state.creator && creators.get(state.creator), method: 'twitch' as const };
  const context = state.founder
    ? await asFounder(browser, { ...options, cookies })
    : person.userId
      ? await signedIn(browser, person.userId, person.method, { ...options, cookies })
      : await browser.newContext(options);
  if (!state.founder && !person.userId) {
    await context.addCookies(
      Object.entries(cookies).map(([name, value]) => ({
        name,
        value,
        domain: 'localhost',
        path: '/',
      })),
    );
  }
  if (state.signedInAgo) {
    await withAdmin(
      (sql) => sql`
        UPDATE sessions SET created_at = created_at - interval '1 day'
        WHERE user_id = ${person.userId ?? ''}
      `,
    );
  }
  if (state.creator && person.userId) await seeUnlocks(person.userId, state.unlocks);
  if (state.refund) await beforeRefund(person.userId ?? '', state.refund);
  const page = await context.newPage();
  const token = state.invite ? inviteToken : null;
  const query = state.unsubscribe ? `?t=${e2eState().unsubscribeTokens[state.unsubscribe]}` : '';
  const variant = state.variantStep ? (variantIds.get(state.variantStep) ?? '') : '';
  const items = state.queue && state.queue !== 'support' ? await fillQueue() : null;
  if (state.releases) {
    await removeReleases();
    await addReleases(releasesInEveryState);
  }
  if (state.playtest) await tellPlaytest(state.playtest === 'told');
  if (state.launch) await prepareLaunch(state.launch === 'out');
  const { sellers } = state;
  if (sellers) {
    await withAdmin(async (sql) => {
      await sellersGone(sql);
      await sellersLive(sql, sellers);
    });
  }
  if (state.checked) await checkedMoney(state.checked);
  const item =
    state.queue === 'support'
      ? await supportItem()
      : items && state.queue && state.queue !== 'list'
        ? items[state.queue]
        : '';
  if (state.after) await page.goto(state.after);
  if (state.afterSeconds) await page.clock.install();
  const account = state.account ? accounts?.[state.account] : '';
  const dispute = state.dispute ? disputes?.[state.dispute] : '';
  const shown = state.person === 'games' ? playerId : state.person ? personId : '';
  const sales = state.sales ? `/sales?view=${state.sales}` : '';
  const address = `${state.path}${variant}${item}${state.lead ? leadId : ''}${shown}${account ?? ''}${sales}${dispute ?? ''}`;
  const open = () =>
    page.goto(
      (state.notifyLink && notifyLinks.get(state.notifyLink)) ??
        (state.newAddressLink
          ? newAddressLink
          : state.bankDetailsLink
            ? bankDetailsLink
            : token
              ? `${state.path}#${token}`
              : `${address}${query}`),
    );
  if (state.until) await openUntil(page, open, state.until);
  else await open();
  const { afterSeconds, ready } = state;
  if (afterSeconds && ready) {
    // Its timers are set a moment after React has the page, so the clock jumps until it shows.
    await expect(async () => {
      await page.clock.fastForward(afterSeconds * 1000);
      await expect(page.locator(ready.selector)).toBeVisible({ timeout: 2_000 });
    }).toPass();
  }
  if (state.signUp) {
    await page.getByRole('textbox', { name: 'Email' }).fill(state.signUp);
    await page.keyboard.press('Enter');
    await page.locator('[data-notify="sent"], [data-notify] [aria-invalid="true"]').waitFor();
  }
  // The review page's email frames have rendered.
  for (const frame of state.variantStep ? [600, 375] : []) {
    await expect(
      page
        .frameLocator(`iframe[title="The email at ${frame}px, light"]`)
        .getByRole('link', { name: 'Sign in with Twitch or YouTube' }),
    ).toBeVisible();
  }
  if (state.invite)
    await expect(page.getByRole('button', { name: 'Create passkey' })).toBeVisible();
  if (state.activate) await activateUntil(page, state.activate);
  if (state.emailSignIn) await emailSignInUntil(page, state.emailSignIn);
  if (state.repliesRead) await readOldReplies(page);
  const { press, opens } = state;
  if (press || opens) {
    const dialog = page.getByRole('dialog');
    // The page's own button: the dialog has one of the same name, which does it.
    const button = page.getByRole('main').getByRole('button', { name: opens, exact: true });
    await expect(async () => {
      if (!(await dialog.isVisible())) {
        if (press) await page.keyboard.press(press);
        if (opens) await button.click({ timeout: 500 });
      }
      await expect(dialog).toBeVisible({ timeout: 500 });
    }).toPass();
    for (const [label, text] of Object.entries(state.fills ?? {}))
      await dialog.getByLabel(label).fill(text);
  }
  // It stays for as long as somebody points at it.
  if (state.unlocks) await page.locator('[data-milestone-card]').hover();
  if (state.refund) await refundUntil(page, state.refund);
  for (const question of state.talk ?? []) {
    await page.getByRole('textbox', { name: 'Your question' }).fill(question);
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-turn]').last()).toContainText(question);
    await expect(page.locator('[data-turn]').last().getByRole('link').first()).toBeVisible();
  }
  if (state.ready && width >= state.ready.from)
    await expect(page.locator(state.ready.selector)).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  // A picture further down loads only once it is near: here, all of them do now.
  await page.evaluate(async () => {
    for (const image of document.images) image.loading = 'eager';
    await Promise.all([...document.images].map((image) => image.decode().catch(() => undefined)));
  });
  // A picture that cannot load has given way to what stands in for it.
  await page.waitForFunction(() =>
    [...document.images].every((image) => !image.complete || image.naturalWidth > 0),
  );
  return page;
}
