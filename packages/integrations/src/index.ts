/**
 * @sp/integrations: clients for outside services (plan 3.2): Stripe, Resend, Claude, Twitch,
 * YouTube and IGDB as they are built, and Sentry error reporting.
 */
export {
  redactTokenUrl,
  reportAlert,
  reportError,
  scrubEvent,
  startSentry,
  type SentrySettings,
} from './sentry';
export {
  TURNSTILE_SITEVERIFY_URL,
  TURNSTILE_TEST_SECRETS,
  turnstileSecret,
  verifyTurnstile,
  type TurnstileFailure,
  type TurnstileOptions,
  type TurnstileResult,
} from './turnstile';
export {
  createMailer,
  emailTransportFor,
  EmailRefusedError,
  EmailTransportError,
  memoryTransport,
  RESEND_EMAILS_URL,
  resendTransport,
  type EmailMessage,
  type EmailTransport,
  type Mailer,
  type MailerOptions,
  type MailStream,
  type MemoryTransport,
  type SendResult,
  type SuppressionReason,
  type TransportMessage,
} from './email';
export {
  isActionable,
  parseResendEvent,
  RESEND_ACTIONABLE_TYPES,
  suppressionFromEvent,
  type ResendActionableType,
  type ResendEvent,
} from './resend-events';
export {
  isSvixSecret,
  resendWebhookSecret,
  SVIX_TOLERANCE_SECONDS,
  svixSignature,
  verifySvix,
  type SvixFailure,
  type SvixHeaders,
  type SvixResult,
} from './svix';
export { alertEmailNotifier, type AlertEmailOptions, type AlertIncident } from './alert-email';
export {
  assertKey,
  backupStorage,
  buildsStorage,
  FileChangedError,
  localDirectoryStorage,
  spacesStorage,
  StorageKeyError,
  type LargeFileOptions,
  type LocalStorageOptions,
  type ObjectStorage,
  type PresignOptions,
  type SpacesConfig,
  type StoredObject,
} from './storage';
export { createMailDomainChecker, type MailDomainChecker, type MailResolver } from './mx';
export {
  TWITCH_API_ORIGIN,
  TWITCH_ID_ORIGIN,
  TWITCH_SCOPES,
  TwitchApiError,
  twitchSignIn,
  type TwitchGrant,
  type TwitchSettings,
  type TwitchSignIn,
  type TwitchUser,
} from './twitch';
export {
  GOOGLE_AUTH_ORIGIN,
  GOOGLE_SCOPES,
  GOOGLE_TOKEN_ORIGIN,
  googleSignIn,
  GoogleSignInError,
  type GoogleAccount,
  type GoogleSettings,
  type GoogleSignIn,
} from './google';
export {
  YOUTUBE_API_ORIGIN,
  youTubeApi,
  YouTubeApiError,
  type YouTubeApi,
  type YouTubeChannel,
  type YouTubeChannelUploads,
  type YouTubeMeter,
  type YouTubeSettings,
  type YouTubeUpload,
  type YouTubeVideo,
} from './youtube';
export {
  twitchAppToken,
  TwitchRateLimitedError,
  type CallOptions,
  type TwitchAppSettings,
  type TwitchAppToken,
} from './twitch-app';
export {
  twitchHelix,
  type CreatedSubscription,
  type EventSubCost,
  type EventSubSubscription,
  type HelixGame,
  type HelixStream,
  type HelixUser,
  type NewSubscription,
  type TwitchHelix,
  type TwitchHelixSettings,
} from './twitch-helix';
export {
  EVENTSUB_TOLERANCE_MS,
  EVENTSUB_VERSIONS,
  eventSubCallback,
  eventSubMessageKey,
  eventSubSettings,
  eventSubSignature,
  isFinalRevocation,
  readEventSub,
  readStoredTwitchEvent,
  storedTwitchEvent,
  verifyEventSub,
  type EventSubCheck,
  type EventSubFailure,
  type EventSubHeaders,
  type EventSubMessage,
  type TwitchEvent,
} from './twitch-eventsub';
export { igdb, IGDB_API_ORIGIN, type Igdb, type IgdbGame, type IgdbSettings } from './igdb';
export { gameLookup, type GameEntry, type GameLookup } from './game-lookup';
export { mailFounder, type FounderMail } from './founder-mail';
export { founderDigestSender, type DigestEmailOptions, type DigestSender } from './digest-email';
export {
  automaticMail,
  fixtureInbox,
  htmlToReplyText,
  MAIL_READ_BYTES,
  parseMail,
  senderCheckOf,
  UnreadableMailError,
  wordsOf,
  type InboundMail,
  type InboundSource,
} from './inbound';
export {
  choice,
  CLAUDE_API_ORIGIN,
  CLAUDE_EFFORT,
  ClaudeApiError,
  claudeClient,
  SELF_CHECK,
  type Claude,
  type ClaudeCall,
  type ClaudeSettings,
  type ClaudeTask,
  type ClaudeUsage,
} from './claude';
export { classifyReply, REPLY_TASK, type ReplyToSort } from './reply-classifier';
export {
  draftAnswer,
  type BankEntry,
  type DraftedAnswer,
  type ReplyToAnswer,
} from './answer-drafter';
export {
  isOurSite,
  linkChecker,
  type LinkCheck,
  type LinkChecker,
  type LinkCheckSettings,
  type LinkRefusal,
} from './link-check';
export {
  feedChannel,
  readWebSubCheck,
  verifyWebSub,
  WEBSUB_HUB,
  WEBSUB_LEASE_SECONDS,
  webSubCallbacks,
  webSubHub,
  WebSubHubError,
  webSubSettings,
  webSubSignature,
  youTubeFeed,
  type WebSubCheck,
  type WebSubHub,
  type WebSubHubSettings,
  type WebSubRequest,
  type WebSubSignatureCheck,
} from './youtube-websub';
export {
  readStoredNotice,
  readYouTubeNotice,
  youTubeNoticeKey,
  type NoticedVideo,
  type YouTubeNotice,
} from './youtube-notice';
export { shortsPage, type ShortsPage, type ShortsPageSettings } from './youtube-shorts';
export { CHANNEL_TASK, readChannel } from './channel-reader';
export {
  csvFileReplies,
  mboxReplies,
  previewReplyImport,
  startsLikeMbox,
  type ReadingBudget,
  type ReplyImportPreview,
} from './reply-import';
export { crashLogsStorage, type PresignedPut, type PresignPutOptions } from './storage';
export {
  checkoutExpiry,
  CHECKOUT_MINUTES,
  DOWNLOADED_GAME_TAX_CODE,
  isHandledStripeEvent,
  paymentOfEvent,
  readStripeWebhook,
  STRIPE_API_ORIGIN,
  STRIPE_EVENTS,
  STRIPE_SIGNATURE_SECONDS,
  StripeApiError,
  stripeClient,
  type NewCheckout,
  type NewRefund,
  type StripeClient,
  type StripeEvent,
  type StripeEventType,
  type StripeSettings,
  type StripeWebhookCheck,
  type WebhookEndpointFacts,
} from './stripe';
