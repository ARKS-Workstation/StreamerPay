/**
 * @sp/domain: business rules (attribution, refund eligibility, the message gate) and the
 * shared conventions they rely on: time-ordered IDs, email normalization, keyed hashes, sealing,
 * log redaction, session tokens and the CSRF check.
 */
export { canonicalEmail, normalizeEmail } from './email';
export { CsvError, parseCsv, type CsvRecord } from './csv';
export {
  EMAIL_PAUSE_DAYS,
  isCommercial,
  isNudge,
  MESSAGE_KINDS,
  STORED_MESSAGE_KIND,
  pauseEnd,
  PREFERENCE_CATEGORIES,
  sendPolicy,
  switchIsOn,
  type MailStreamName,
  type MessageKind,
  type NudgeKind,
  type StoredMessageKind,
  type PreferenceCategory,
  type RecipientState,
  type SendDecision,
  type SuppressionReason,
} from './send-policy';
export {
  maskEmail,
  ONE_CLICK_PATH,
  PREFERENCES_PATH,
  readUnsubscribeToken,
  UNSUBSCRIBE_PAGE_PATH,
  unsubscribeLinks,
  unsubscribeToken,
} from './unsubscribe';
export { joinUrl, leadToken, readLeadToken, type LeadTokenClaims } from './lead-token';
export {
  channelUrlHint,
  channelUrlInText,
  channelUrlsInText,
  checkLeadRow,
  countOutcomes,
  decideLeads,
  isEmailSyntaxOk,
  LEAD_COLUMNS,
  LeadImportError,
  type LeadImportProblem,
  addressesToLookUp,
  domainsToCheck,
  headerNames,
  mapColumns,
  OUTCOME_TEXT,
  parseFormDate,
  readLeadFile,
  type CheckedLead,
  type ColumnMapping,
  type DateOrder,
  type KnownAddresses,
  type LeadColumn,
  type LeadDecision,
  type LeadOutcome,
  type MailDomain,
  type RawLead,
} from './lead-import';
export { isUuid, isUuidv7, uuidv7, uuidv7Floor, uuidv7Time } from './ids';
export {
  accountHashCandidates,
  accountMatches,
  canonicalBankAccount,
  canonicalIban,
  canonicalIp,
  generateKeyEntry,
  bankFileMatches,
  hashAccount,
  hashBankFile,
  hashIp,
  ipHashCandidates,
  ipMatches,
  KEY_ENV,
  KeyError,
  Keyring,
  loadKeyrings,
  open,
  parseKeyring,
  rateLimitHash,
  rateLimitIpBucket,
  seal,
  type BankAccount,
  type KeyedHash,
  type Keyrings,
  type Sealed,
} from './keys';
export {
  createLogger,
  LOG_REDACT_PATHS,
  SECRET_ENV_NAMES,
  type DestinationStream,
  type Logger,
  type LoggerOptions,
} from './logging';
export { acceptRequestId, clientIp, REQUEST_ID_HEADER } from './requests';
export {
  checkCsrf,
  CSRF_REFUSAL_MESSAGE,
  fromOwnPage,
  normalizeOrigin,
  SAFE_METHODS,
  type CsrfRefusal,
  type CsrfVerdict,
  type HeaderReader,
} from './csrf';
export {
  clearSessionCookie,
  hashSessionToken,
  isSessionToken,
  newSessionToken,
  readHostCookie,
  readSessionCookie,
  serializeSessionCookie,
  SESSION_COOKIE_NAME,
  sessionCookieAttributes,
  type SessionCookieAttributes,
} from './sessions';
export {
  CODE_MAX,
  CODE_MIN,
  CODE_PATTERN,
  codeBase,
  codeCandidates,
  codeFromName,
  neutralDigits,
  PLATFORM_LETTER,
  type CodePlatform,
} from './codes';
export {
  clearSignInCookie,
  newSignInNonce,
  openSignInState,
  readSignInCookie,
  sameBrowser,
  sealSignInState,
  serializeSignInCookie,
  signInCodeVerifier,
  signInReturn,
  SIGN_IN_COOKIE_NAME,
  SIGN_IN_STATE_SECONDS,
  type SignInProvider,
  type SignInReturn,
  type SignInState,
} from './sign-in-state';
export {
  DESCRIPTION_CODE_PATTERN,
  descriptionHasCode,
  newDescriptionCode,
  readChannelLink,
  readVideoLink,
  type YouTubeChannelRef,
} from './youtube-channel';
export { channelAvatarUrl } from './avatars';
export {
  checkoutPath,
  checkoutSlugOf,
  CODE_PARAM,
  creatorAvatarPath,
  creatorHandleOf,
  creatorPagePath,
  BUYER_TERMS_PATH,
  creatorPreviewPath,
  gamePath,
  gamePreviewPath,
  gameSlugOf,
  invitePath,
  JOIN_PATH,
  ACCOUNT_PATH,
  LIBRARY_PATH,
  readCreatorHandle,
  readGameSlug,
  REF_PARAM,
  storeLinks,
  TAG_PARAM,
  WITHDRAWAL_PATH,
  type CodeLink,
  type StoreLinks,
} from './game-links';
export {
  formatSigningKey,
  keyFingerprint,
  parseSigningKey,
  publicSigningKey,
  readPublicKeys,
  SIGNING_KEY_BITS,
  SIGNING_PURPOSES,
  SigningKey,
  SigningKeyError,
  signingKeyId,
  TEST_KEY_PREFIX,
  TrustedKeys,
  type KeySlot,
  type ListedKey,
  type PublicSigningKey,
  type PublicSigningKeys,
  type SigningPurpose,
} from './signing-keys';
export {
  newOpaqueToken,
  readOpaqueToken,
  sameHash,
  type OpaqueToken,
  type OpaqueTokenKind,
} from './opaque-tokens';
export {
  ACTIVATE_PATH,
  cleanDeviceName,
  GAME_LICENCE_PATH,
  newUserCode,
  readUserCode,
} from './activation';
export {
  gamesNamed,
  isStreamName,
  matchStream,
  type StreamGame,
  type StreamMatch,
  type StreamReason,
  type StreamSignal,
} from './stream-match';
export {
  inviteTexts,
  offerText,
  textKit,
  type InviteTexts,
  type TextKit,
  type TextKitFor,
} from './text-kit';
export {
  clearCodeCookie,
  CODE_COOKIE_NAME,
  keepsItsPlace,
  readCodeCookie,
  readCreatorCode,
  readTrackingTag,
  serializeCodeCookie,
  withCodeCookie,
  type AppliedCode,
  type CodeOwner,
} from './applied-code';
export {
  DEVICE_COOKIE_NAME,
  deviceHash,
  newDeviceId,
  readDeviceCookie,
  serializeDeviceCookie,
} from './device';
export {
  BROWSER_FAMILIES,
  browserFamily,
  isOwnStep,
  isPrefetch,
  isProgram,
  isReload,
  type BrowserFamily,
} from './visits';
export {
  ownWords,
  readableText,
  REPLY_KEEP_LIMIT,
  REPLY_READ_LIMIT,
  type OwnWords,
} from './reply-text';
export {
  ANSWER_TOPICS,
  keptClassification,
  quotedRecipients,
  REPLY_CATEGORIES,
  REPLY_STAGES,
  REPLY_TOPICS,
  replyActions,
  SENDER_CHECKS,
  wantsDraft,
  withoutLinkTokens,
  type AnswerTopic,
  type AutomaticMail,
  type ReplyActions,
  type ReplyCategory,
  type ReplyClassification,
  type ReplySender,
  type ReplyStage,
  type ReplyTopic,
  type SenderCheck,
  type SortedReply,
} from './replies';
export { stopRequest, type StopReading, type StopRequest } from './stop-request';
export {
  CONFIDENCE,
  FOUNDER_REASONS,
  founderReason,
  type Confidence,
  type FounderReason,
  type ModelAnswer,
  type NoAnswerReason,
} from './model-answers';
export {
  newNotifyTokenHash,
  NOTIFY_CONFIRM_PATH,
  notifyConfirmUrl,
  notifyToken,
  notifyTokenHash,
} from './notify';
export {
  channelPageUrl,
  readTwitchLogin,
  shownChannelName,
  shownVideoTitle,
  streamerName,
  videoPageUrl,
  type ChannelAddress,
} from './channels';
export {
  matchVideo,
  type VideoMatch,
  type VideoReason,
  type VideoSignal,
  type VideoWords,
} from './video-match';
export { nextQuotaDay, quotaDay } from './youtube-quota';
export {
  broadcastState,
  MAYBE_LIVE_HOURS,
  maybeLiveUntil,
  nextBroadcastCheck,
  type BroadcastFacts,
  type BroadcastState,
} from './youtube-live';
export {
  isLinkOf,
  readStreamerLink,
  type LinkedStreamer,
  type StreamerLink,
} from './streamer-link';
export { givesCode } from './stream-match';
export {
  afterLook,
  isStillMissing,
  linkHealth,
  linksIn,
  mayBeShort,
  QUICK_LOOKS,
  type LinkHealth,
  type LinkLook,
  type LinkStatus,
  type VideoLinks,
} from './video-links';
export {
  ANSWER_MAX,
  ANSWER_SUBJECT_MAX,
  answerSubject,
  keptDraft,
  letterLine,
  letterText,
  type AnswerDraft,
} from './answers';
export { tierVerdict, type TierFacts, type TierVerdict } from './creator-tier';
export {
  asksToStop,
  csvReplies,
  linkInReply,
  namedChannelUrl,
  REPLY_COLUMNS,
  REPLY_OUTCOME_TEXT,
  ReplyImportError,
  replySorter,
  sentAtOf,
  type NamedChannel,
  type OldReply,
  type ReplyColumn,
  type ReplyImportOutcome,
  type ReplyImportRow,
  type ReplyingLead,
  type ReplyToRead,
} from './reply-import';
export { disclosureLines, writtenShares, type DisclosureLines } from './disclosure';
export { isAwaited, mailPriority } from './send-policy';
export { videoPictureUrl } from './avatars';
export {
  CHAT_COMMANDS,
  chatName,
  chatReplies,
  type ChatChannel,
  type ChatCommand,
  type ChatGame,
  type ChatReplies,
  type ChatStreamer,
} from './chat-replies';
export {
  CHAT_BOTS,
  chatPath,
  readNightbotChannel,
  type ChatBot,
  type PlatformChannel,
} from './chat-bots';
export {
  canSendNudge,
  mayNudge,
  NUDGE_WAIT_HOURS,
  type NudgeDecision,
  type NudgeRecipientFacts,
  type NudgeRefusal,
  type NudgeWordingFacts,
  waitsForStream,
} from './message-gate';
export {
  earliestTermsStart,
  NOTICE_KINDS,
  noticeStart,
  TERMS_NOTICE_DAYS,
  TERMS_RULES,
  type NoticeDelivery,
  type NoticeKind,
  type NoticeText,
  type TermsRule,
} from './notices';
export { emailChangeToken, emailChangeUrl, readEmailChangeToken } from './email-change';
export { NEW_ADDRESS_PATH, NOTICES_PATH, PAYOUT_DETAILS_PATH } from './dashboard-paths';
export {
  newOrderSnapshot,
  orderSnapshotJson,
  OrderSnapshotError,
  readOrderSnapshot,
  type NewOrder,
  type OrderCodeSource,
  type OrderSnapshot,
  type StoredOrderSnapshot,
} from './order-snapshot';
export {
  cardFeeCents,
  takenCents,
  PAYMENT_CURRENCY,
  usCents,
  type BalanceTransactionFacts,
  type ChargeFacts,
  type CheckoutFacts,
  type DisputeFacts,
  type FraudWarningFacts,
  type NewRefund,
  type PaymentFacts,
  type PaymentRef,
  type RefundFacts,
  type RiskLevel,
  type StripeFeeFacts,
} from './payments';
export { BADGE_DISCLOSURE } from './disclosure';
export {
  refundEligibility,
  refundWindowEnds,
  type RefundEligibility,
  type RefundOrder,
} from './refund-eligibility';
export { BADGE_DISCLOSURE, BADGE_LABEL } from './disclosure';
export { refundEligibility, type RefundEligibility, type RefundOrder } from './refund-eligibility';
export { VARIANT_HARMS, variantHarms, type VariantHarm, type VariantResults } from './variant-harm';
export { differentBuyers, salesToDifferentBuyers, sameBuyer, type BuyerTraits } from './buyers';
export { isSignInCode, newSignInCodeHash, readSignInCode, signInCode } from './sign-in-code';
export {
  ANNOUNCED_CLOSINGS,
  CASE_OUTCOMES,
  caseLook,
  caseStep,
  CLOSING_REASONS,
  closesOn,
  fixBy,
  fixOver,
  mayWaitLonger,
  REINSTATED_FOR,
  REVIEW_WAITS,
  reviewDue,
  reviewLimit,
  stepDay,
  SUSPENSION_REASONS,
  type AccountCase,
  type AnnouncedClosing,
  type CaseOutcome,
  type CaseStep,
  type ClosingReason,
  type ReinstateReason,
  type ReviewWait,
  type SuspensionReason,
} from './account-cases';
export {
  accountCountry,
  accountEnding,
  bankAccountOf,
  mentionsAccount,
  bankDetailsSchema,
  enteredAccount,
  bankDetailsMatch,
  batchName,
  hashBankDetails,
  hashLikeAccounts,
  openAccountEnding,
  openBankDetails,
  payoutDetailsLink,
  sealAccountEnding,
  sealBankDetails,
  type BankDetails,
  type PayoutBatchRef,
  type PayoutInstruction,
  type PayoutProfileRef,
  type PayoutProvider,
  type PayoutStatus,
  type ProviderBatchRef,
} from './payouts';
export { BANK_KINDS, payeeNameOf, type BankKind } from './bank-fields';
export { listScreener, type PayeeScreener, type Screening } from './payee-screening';
export {
  BANK_FILE_FORMATS,
  csvFormat,
  ManualBankFile,
  type BankFile,
  type BankFileFormat,
  type BankFileStore,
} from './bank-file';
export {
  addWorkingDays,
  isWorkingDay,
  nextPayoutDay,
  payoutDay,
  payoutDayAfter,
  payoutPeriod,
  workingDaysSince,
} from './payout-days';
export { samePersonName } from './person-names';
export {
  isSupportTopic,
  newSupportReference,
  SUPPORT_AUTHORS,
  SUPPORT_MESSAGE_MAX,
  SUPPORT_STARTS,
  SUPPORT_TOPIC_NAMES,
  SUPPORT_TOPICS,
  supportReferenceIn,
  supportSubject,
  THREAD_TOPICS,
  withReference,
  type SupportAuthor,
  type SupportStart,
  type SupportTopic,
  type ThreadTopic,
} from './support';
export * from './overlay';
export {
  OVERLAY_SECRET_PATTERN,
  overlayTicket,
  overlayToken,
  overlayUrl,
  readOverlayTicket,
  readOverlayToken,
  type OverlayTicket,
  type OverlayToken,
} from './overlay-tokens';
export { BALANCE_SUBJECTS, balanceSubject, type BalanceSubject } from './stripe-balance';
export {
  disputeAnswer,
  stageOf,
  type DisputeAnswer,
  type DisputedPayment,
  type DisputeEvidence,
  type DisputeReason,
  type DisputeRecords,
  type DisputeStage,
} from './disputes';
export { disputeEvidence } from './dispute-evidence';
export {
  BREACH_CLAUSES,
  LICENCE_BREACHES,
  LICENCE_OUTCOMES,
  licenceEndsOn,
  licenceMayEnd,
  mayPauseLicence,
  objectionDue,
  type LicenceBreach,
  type LicenceOutcome,
} from './licence-cases';
export { payoutBar, salesToPayout, type PayoutBar, type PayoutProgress } from './payout-bar';
export { seriesStall, type SeriesStall, type TrackedContent } from './series';
export {
  asksForPerson,
  ASSISTANT_ANSWER_MAX,
  ASSISTANT_FLOWS,
  assistantAnswerProblems,
  HAND_OVER_REASONS,
  QUESTION_FOR_PERSON,
  URGENT_FOR_PERSON,
  urgentForPerson,
  type AnswerGrounds,
  type AnswerProblem,
  type AssistantFlow,
  type HandOverReason,
  type UrgentForPerson,
} from './assistant';
export {
  dayOf,
  lastMonth,
  LEDGER_AMOUNTS,
  nextDay,
  postingsHeading,
  postingsLine,
  startOfDay,
  totalsHeading,
  totalsLine,
  type DayRange,
  type LedgerAmount,
  type LedgerAmounts,
  type LedgerRow,
  type LedgerTotal,
} from './ledger-file';
export { recapText, type RecapFacts, type RecapText } from './recap';
