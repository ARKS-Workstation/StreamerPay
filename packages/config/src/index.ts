/**
 * @sp/config: the agreed terms from plan section 2 and validated environment settings.
 */
export {
  TERMS_VERSION,
  gameTerms,
  snapshot,
  terms,
  termsSchema,
  validateTerms,
  type GameTerms,
  type Terms,
  type TermsSnapshot,
} from './terms';
export {
  backupEnvironmentSchema,
  companyIdentity,
  isPlaceholder,
  siteCompany,
  siteCompanyEnvironmentSchema,
  databaseCaCert,
  DEV_PUBLIC_ORIGIN,
  emailEnvironmentSchema,
  EnvironmentError,
  googleEnvironmentSchema,
  baseEnvironmentSchema,
  publicOrigin,
  loadEnvironment,
  serviceEnvironmentSchema,
  twitchEnvironmentSchema,
  youTubeEnvironmentSchema,
  type BackupEnvironment,
  type BaseEnvironment,
  type CompanyEnvironment,
  type CompanyIdentity,
  type SiteCompany,
  type SiteCompanyEnvironment,
  type EmailEnvironment,
  type GoogleEnvironment,
  type ServiceEnvironment,
  type TwitchEnvironment,
  type YouTubeEnvironment,
} from './environment';
export { ROUTE_LIMITS, type Limit, type RateLimitedRoute, type RouteLimits } from './rate-limits';
export {
  SESSION_METHODS,
  SESSION_POLICIES,
  SESSION_RETENTION_DAYS,
  SESSION_TOUCH_SECONDS,
  type SessionMethod,
  type SessionPolicy,
} from './sessions';
export {
  CONSOLE_LINK_SECONDS,
  MIN_FOUNDER_PASSKEYS,
  RELEASE_TOKEN_HOURS,
  WEBAUTHN_CHALLENGE_SECONDS,
} from './console';
export { CONFIRM_LINK_SECONDS, SIGN_IN_CODE_SECONDS, SIGN_IN_CODE_TRIES } from './email';
export { termSettings, type SettingKind, type TermSetting } from './term-settings';
export {
  CARD_FEE_ESTIMATE,
  estimatedCardFee,
  perSaleExample,
  type CardFeeEstimate,
  type PerSaleExample,
} from './estimates';
export {
  E2_AFTER_E1_DAYS,
  SEQUENCE_STEPS,
  WAVE_AHEAD_DAYS,
  WAVE_EVERY_DAYS,
  WAVE_PAUSE_BPS,
  WAVE_SIZE,
  type SequenceStepName,
} from './sequence';
export {
  CODE_COOKIE_SECONDS,
  DEVICE_COOKIE_SECONDS,
  DEVICE_ID_ON_VISITS,
  PRICE_TAX_BEHAVIOR,
  VISIT_WINDOW_SECONDS,
  type PriceTaxBehavior,
} from './storefront';
export { assetsEnvironmentSchema, type AssetsEnvironment } from './environment';
export {
  BADGE_OPACITY,
  BADGE_POLL_SECONDS,
  CRASH_LOG_MAX_BYTES,
  DEVICE_CODE_PICKUP_SECONDS,
  DEVICE_CODE_POLL_LEEWAY_SECONDS,
  DEVICE_CODE_POLL_SECONDS,
  DEVICE_CODE_RETENTION_HOURS,
  DEVICE_CODE_SECONDS,
  DOWNLOAD_URL_MINUTES,
  HEARTBEAT_SECONDS,
  IDEMPOTENCY_HOURS,
  LICENCE_REFRESH_AFTER_HOURS,
  LICENCE_TOKEN_DAYS,
  MANIFEST_VALID_DAYS,
  MAX_ACTIVE_DEVICES,
  OFFLINE_QUEUE_DAYS,
  REFRESH_TOKEN_DAYS,
  USER_CODE_ALPHABET,
  USER_CODE_LENGTH,
} from './game-api';
export { SIGNING_PUBLIC_KEYS } from './signing-keys';
export { licenceEnvironmentSchema, type LicenceEnvironment } from './environment';
export {
  ourHosts,
  twitchMonitoringEnvironmentSchema,
  twitchWebhookEnvironmentSchema,
  type TwitchMonitoringEnvironment,
} from './environment';
export { FOUNDER_DIGEST, REFUND_REVIEW_DAYS } from './founder-queue';
export {
  REPLIES_READ_FROM_STRANGERS,
  REPLIES_READ_PER_SENDER,
  REPLY_CHECKS_A_WEEK,
} from './replies';
export { claudeEnvironmentSchema, type ClaudeEnvironment } from './environment';
export {
  isTurnstileTestKey,
  TURNSTILE_ORIGIN,
  turnstileEnvironmentSchema,
  type TurnstileEnvironment,
} from './environment';
export {
  buildsEnvironmentSchema,
  releaseToolEnvironmentSchema,
  type BuildsEnvironment,
  type ReleaseToolEnvironment,
  youTubeMonitoringEnvironmentSchema,
  youTubeWebhookEnvironmentSchema,
  type YouTubeMonitoringEnvironment,
} from './environment';
export { YOUTUBE_ALERT_UNITS, YOUTUBE_DAILY_UNITS, YOUTUBE_MONITORING_UNITS } from './youtube';
export {
  BACKUP_DAYS,
  CLOSED_ACCOUNT_DAYS,
  RETENTION_DAYS,
  YOUTUBE_REFRESH_DAYS,
} from './retention';
export { SHORT_MAX_SECONDS } from './youtube';
export { BUILDS_AT_CDN } from './game-api';
export { CHAPTER_EVENTS_PER_LICENCE, DOWNLOADS_PER_LICENCE } from './rate-limits';
export { CREATOR_COPIES_FOR, FULL_TIER } from './creator-tiers';
export { LINK_EVIDENCE } from './link-evidence';
export { PLAY_EVIDENCE } from './play-evidence';
export { TOP_FIT } from './top-fit';
export { NO_SALE, NUDGE_OFFER_DAYS, SERIES_STALL } from './nudge-triggers';
export { founderCallEnvironmentSchema, type FounderCallEnvironment } from './environment';
export { TWITCH_PLAYER_ORIGIN } from './environment';
export { CREATOR_PAGE_VIDEOS } from './storefront';
export { CHAT_REPLY_LIMIT, CHAT_REPLY_SECONDS } from './chat';
export { formatShare } from './shares';
export { BADGE_EVENTS_AT_ONCE, CRASH_UPLOAD_MINUTES } from './game-api';
export { crashLogsEnvironmentSchema, type CrashLogsEnvironment } from './environment';
export { DISPUTE_HOLD, NOTICE_DAYS, WHOLE_DISPUTE_PERCENT } from './notices';
export { FRESH_SIGN_IN_SECONDS } from './sessions';
export {
  stripeEnvironmentSchema,
  stripeWebhookEnvironmentSchema,
  type StripeEnvironment,
} from './environment';
export { REFUND_RULES, WITHDRAWAL_COUNTRIES, WITHDRAWAL_DAYS } from './refunds';
export { VARIANT_HARM } from './sequence';
export { METRICS, REPEAT_SELLER } from './metrics';
export {
  BUYERS_BY_HAND_AFTER_DAYS,
  EARLIER_PAYOUT_MINIMUMS,
  PAYOUT_WATCH,
  type EarlierPayoutMinimums,
} from './payouts';
export { LIVE_NOW_MOST, PROVEN_SELLER_MIN_CENTS } from './perks';
export {
  COUNTRIES,
  IBAN_COUNTRIES,
  IBAN_NOT_ALWAYS,
  NO_PAYOUT_COUNTRIES,
  US_ACCOUNT_COUNTRIES,
} from './payout-countries';
export { OWN_PURCHASE } from './own-purchase';
export { BOOST_PROMISED_BPS } from './boost';
export { MANIFEST_RENEW_DAYS } from './game-api';
export { E3_AFTER_E2_DAYS, E3_NEEDS_DAYS_LEFT, E3_PER_HOUR } from './sequence';
export { REFUND_BANK_DAYS, REFUND_PERSON_DAYS } from './refunds';
export { BUYER_MIN_AGE, GAME_KEPT, SUPPORT_DAYS } from './support';
export { CHECKOUT_MINUTES } from './storefront';
export {
  OVERLAY_ANSWER_SECONDS,
  OVERLAY_FRESH_SECONDS,
  OVERLAY_POLL_SECONDS,
  OVERLAY_RETRY_SECONDS,
  OVERLAY_TICKET_MINUTES,
  OVERLAY_TICKET_RENEW_DAYS,
} from './overlay';
export {
  LAUNCH_MAIL_HOURS,
  LAUNCH_NEWS_DAYS,
  launchMailsPerHour,
  USUAL_LAUNCH_MAIL_HOURS,
  type LaunchMailHours,
} from './launch';
export { OWN_PURCHASES_AGAIN, REFUND_RATE, TYPED_FAR } from './fraud-rules';
export { RECAP } from './recap';
export { AI_PRICES, ASSISTANT } from './assistant';
export { SHARED_COPY_DEVICES } from './game-api';
export { MANIFEST_LAST_DAYS } from './game-api';
