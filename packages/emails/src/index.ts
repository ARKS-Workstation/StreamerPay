/**
 * @sp/emails: React Email templates with typed ledger slots (plan 11.5, design 10).
 */
export { BaseLayout, type BaseLayoutProps } from './base-layout';
export { Details, InlineLink, MonoBlock, Paragraph, PrimaryButton, Title } from './parts';
export { renderEmail, type RenderedEmail } from './render';
export { emailSamples, SAMPLE_COMPANY, SAMPLE_ORIGIN, type EmailSample } from './samples';
export { EMAIL_FONT_FILES, emailFontUrl } from './styles';
export { CODE_PREHEADER, CODE_SUBJECT, CodeEmail, type CodeEmailProps } from './templates/code';
export { ConfirmEmail, type ConfirmEmailProps } from './templates/confirm';
export { NoteEmail, type NoteEmailProps } from './templates/note';
export {
  fillSlots,
  formatPlaytime,
  joinedSlots,
  ledgerSlotValues,
  recipientSlotValues,
  SlotError,
  slotKey,
  slotKeys,
  SLOTS,
  slotsIn,
  termSlotValues,
  type LedgerFigures,
  type SlotName,
  type SlotSource,
  type SlotValues,
} from './slots';
export {
  checkDraft,
  ownLinks,
  type DraftCheckOptions,
  type DraftProblem,
  type DraftProblemKind,
} from './draft-check';
export {
  E1_DRAFT,
  E2_DRAFT,
  FORM_PROMISE,
  LEAD_DRAFTS,
  REPLY_SIGN_IN_DRAFT,
  SIGN_IN_BUTTON,
  type VariantText,
} from './lead-drafts';
export {
  checkVariant,
  LeadNote,
  paragraphsOf,
  type LeadNoteProps,
  type VariantProblem,
} from './templates/lead-note';
export {
  digestSubject,
  FounderDigestEmail,
  type FounderDigestContent,
  type FounderDigestEmailProps,
} from './templates/digest';
export { notifyConfirmation, type NotifyConfirmation } from './notify';
export { ANSWER_DRAFTS, type AnswerText } from './answer-drafts';
export { AnswerEmail, type AnswerEmailProps } from './templates/answer';
export { formatShare } from '@sp/config';
export {
  checkNudge,
  nudgeNote,
  wordingProblems,
  type FilledWords,
  type NudgeCheck,
  type NudgeLead,
  type NudgeWords,
} from './templates/nudge';
export {
  closingNotice,
  holdNotice,
  noticeDay,
  payoutFailedNotice,
  referralQuestion,
  suspensionNotice,
  policyNotice,
  termsNotice,
  transferNotice,
  warningNotice,
  WITHHELD,
  type Closing,
  type ClosingReason,
  type Hold,
  type HoldReason,
  type Notice,
  type PayoutFailed,
  type ReferralQuestion,
  type Suspension,
  type SuspensionReason,
  type TermsChange,
  type Warning,
} from './notices';
export { NoticeEmail, type NoticeEmailProps } from './templates/notice';
export { newAddressConfirmation } from './new-address';
export { payoutDetailsConfirmation } from './payout-details';
export { cameBack } from './account-security';
export {
  ReceiptEmail,
  receiptSubject,
  type PrintedLine,
  type PrintedSection,
  type ReceiptEmailProps,
  type ReceiptOrder,
  type ReceiptWithdrawal,
} from './templates/receipt';
export {
  LINK_FIX_DRAFTS,
  LINK_FIX_SLOTS,
  linkFixPlatform,
  MISSING_LINK_STREAM_DRAFT,
  MISSING_LINK_VIDEO_DRAFT,
  type LinkFixPlatform,
} from './link-fix-drafts';
export { linkFixValues, linkFixWords, type LinkFix } from './templates/link-fix';
export {
  RefundEmail,
  refundSubject,
  type RefundedOrder,
  type RefundEmailProps,
} from './templates/refund';
export {
  RefundFailedEmail,
  refundFailedSubject,
  type RefundFailedEmailProps,
} from './templates/refund-failed';
export {
  addedSignInNotice,
  closedNotice,
  closingOffNotice,
  reinstatedNotice,
  reviewEndNotice,
  reviewWaitNotice,
  secondAccountNotices,
  signInNotice,
  warningSettledNotice,
  type AddedSignIn,
} from './account-notices';
export {
  codeMovedNotice,
  codeReceivedNotice,
  referralGivenNotice,
  referralReleasedNotice,
  referralTakenNotice,
  referralVoidedNotice,
  type OnePerson,
} from './correction-notices';
export { INVITE_PITCH, invitePitch } from './invite';
export { NumbersEmail, type NumbersEmailProps } from './templates/numbers';
export {
  PayoutPaidEmail,
  payoutPaidSubject,
  type PayoutPaidEmailProps,
  type SentPayout,
} from './templates/payout-paid';
export { E3_PLAYTEST_DRAFT, PLAYTEST_INVITE_DRAFT } from './playtest-drafts';
export { E3_LAUNCH_DRAFT, LAUNCH_CODE_DRAFT, LAUNCH_DRAFT } from './launch-drafts';
export { isLaunchStep, newsSlots } from './news-drafts';
export { launchValues, launchWords, type LaunchNews } from './launch';
export {
  launchEmail,
  playtestInviteWords,
  playtestMoment,
  playtestMovedWords,
  playtestOverWords,
  playtestValues,
  type LaunchWords,
  type Playtest,
} from './playtest';
export {
  emailPictureUrl,
  LaunchEmail,
  type EmailPicture,
  type LaunchEmailProps,
} from './templates/launch';
export { SupportEmail, type SupportEmailProps } from './templates/support';
export {
  BREACH_IS,
  endedNotice,
  gaveUpNotice,
  givenBackNotice,
  keptNotice,
  pausedNotice,
  plannedEndNotice,
  type Breach,
  type LicenceNotice,
} from './licence-notices';
export { emailDates, PayoutBar, type EmailDates, type PayoutBarProps } from './payout-bar';
export {
  FirstSaleClearedEmail,
  firstSaleClearedSubject,
  type ClearedSale,
  type FirstSaleClearedEmailProps,
} from './templates/first-sale-cleared';
export {
  BANK_DETAILS_SUBJECT,
  BankDetailsEmail,
  type BankDetailsEmailProps,
  type WaitingMoney,
} from './templates/bank-details';
export {
  NO_SALE_DRAFTS,
  NO_SALE_SLOTS,
  NO_SALE_STEP,
  ownSlotsOf,
  STALL_MONEY_SLOTS,
  STALL_NEXT_DRAFT,
  STALL_SLOTS,
  STALL_SOLD_DRAFT,
} from './nudge-drafts';
export {
  noSaleValues,
  noSaleWords,
  stallValues,
  stallWords,
  type LinkCheck,
  type StallFacts,
} from './templates/series';
export {
  nameSales,
  salesCreditedNotice,
  salesTakenBackNotice,
  type NamedSales,
  type NoSale,
} from './correction-notices';
export { disputeHoldEndedNotice, flagsClearedNotice, limitedTierNotice } from './account-notices';
export {
  RecapEmail,
  recapSubject,
  type RecapEmailProps,
  type RecapLink,
  type RecapPart,
} from './templates/recap';
export {
  RefundDeclinedEmail,
  refundDeclinedSubject,
  type DeclinedRefund,
  type RefundDeclinedEmailProps,
} from './templates/refund-declined';
export { payoutArrivedNotice, type PayoutArrived } from './notices';
