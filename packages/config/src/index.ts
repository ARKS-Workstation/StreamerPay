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
export { CONSOLE_LINK_SECONDS, MIN_FOUNDER_PASSKEYS, WEBAUTHN_CHALLENGE_SECONDS } from './console';
export { CONFIRM_LINK_SECONDS, SIGN_IN_CODE_SECONDS } from './email';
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
export { PRICE_TAX_BEHAVIOR, type PriceTaxBehavior } from './storefront';
export { assetsEnvironmentSchema, type AssetsEnvironment } from './environment';
