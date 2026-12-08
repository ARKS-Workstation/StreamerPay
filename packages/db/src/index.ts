/**
 * @sp/db: plain SQL migrations (applied as sp_migrator), the roles that enforce who may change
 * what (plan 4.2), Drizzle table definitions for typed queries, and the ledger writer.
 */
export {
  MIGRATIONS_DIR,
  loadMigrations,
  migrate,
  type MigrateResult,
  type Migration,
} from './migrate';
export {
  creatorLedgerFigures,
  IdempotencyConflictError,
  insertEntryGroup,
  type LedgerAccountType,
  type CreatorLedgerFigures,
  type LedgerGroupInput,
  type LedgerGroupKind,
  type LedgerGroupResult,
  type LedgerLineName,
  type NewLedgerLine,
  type StoredLedgerLine,
} from './ledger';
export {
  createRateLimiter,
  pruneRateLimitHits,
  type RateLimiter,
  type RateLimitResult,
  type RateLimitSubject,
  type SubjectHasher,
} from './rate-limit';
export {
  createSessionStore,
  pruneSessions,
  revokeUserSessions,
  SessionUserError,
  type IssuedSession,
  type Session,
  type SessionStore,
  type SessionStoreOptions,
  type SignInInput,
} from './sessions';
export {
  CONSOLE_INVITE_ACTOR,
  consoleRegistrationUrl,
  consumeChallenge,
  founderPasskeys,
  FounderNotFoundError,
  insertPasskey,
  LastOwnPasskeyError,
  listFounderPasskeys,
  listFounders,
  PasskeyNotFoundError,
  revokePasskey,
  signOutFounderEverywhere,
  type FounderSummary,
  type PasskeySummary,
  issueConsoleInvite,
  issueRecoveryLink,
  liveFounder,
  PASSKEY_TRANSPORTS,
  pruneWebauthnChallenges,
  recordPasskeyUse,
  RecoveryTargetError,
  signInPasskey,
  storeChallenge,
  usableLink,
  useLink,
  type ConsumedChallenge,
  type Founder,
  type IssuedLink,
  type NewPasskey,
  type RegistrationLinkKind,
  type StoredPasskey,
  type UsableLink,
} from './console';
export {
  listAuditRecords,
  withAudit,
  writeAudit,
  type AuditedChange,
  type AuditEntry,
  type AuditRecord,
} from './audit';
export {
  createSwitchReader,
  KILL_SWITCHES,
  listSwitches,
  setStatusBanner,
  setSwitch,
  STATUS_BANNER,
  storedBanner,
  SWITCH_CACHE_MS,
  UnknownSwitchError,
  type BannerLevel,
  type KillSwitch,
  type StatusBanner,
  type SwitchChange,
  type SwitchReader,
  type SwitchState,
} from './switches';
export {
  emailPreferences,
  recipientState,
  saveEmailPreferences,
  suppressionReason,
  unsubscribeAddress,
  type EmailPreferences,
  type SuppressionReason,
} from './suppressions';
export {
  applyResendEvent,
  PROVIDER_EVENT_RETENTION_DAYS,
  pgBossPolicy,
  pruneProviderEvents,
  RESEND_EVENT_JOB,
  RESEND_EVENT_POLICY,
  storeProviderEvent,
  type ApplyResult,
  type Provider,
  type SuppressionDecision,
} from './provider-events';
export {
  createAlerter,
  founderAlertRecipients,
  type Alert,
  type Alerter,
  type AlertNotifier,
  type Incident,
  type RaiseResult,
} from './alerts';
export { pgConnection, postgresSsl, type VerifiedTls } from './tls';
export { WORKER_STALE_SECONDS, workerHeartbeatAge } from './heartbeat';
export { importLeads, knownAddresses, type NewLead } from './leads';
export {
  cancelMessage,
  lockMessage,
  markMessageSending,
  MESSAGE_SEND_JOB,
  MESSAGE_SEND_POLICY,
  MessageBusyError,
  MessageKeyConflictError,
  queueMessage,
  recordProviderId,
  type QueuedMessage,
  type QueueMessageInput,
  type TransactionalQueue,
} from './messages';
export { MESSAGE_CANCEL_REASONS, type MessageCancelReason } from './schema/messages';
export {
  approveVariant,
  getVariant,
  listVariants,
  retireVariant,
  saveVariantDraft,
  VariantStateError,
  type Variant,
  type VariantChange,
  type VariantStatus,
} from './variants';
