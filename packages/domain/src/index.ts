/**
 * @sp/domain: business rules (attribution, refund eligibility, the message gate) and the
 * shared conventions they rely on: time-ordered IDs, email normalization, keyed hashes, sealing
 * and log redaction.
 */
export { canonicalEmail, normalizeEmail } from './email';
export { isUuidv7, uuidv7, uuidv7Time } from './ids';
export {
  accountHashCandidates,
  accountMatches,
  canonicalBankAccount,
  canonicalIban,
  canonicalIp,
  generateKeyEntry,
  hashAccount,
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
  seal,
  type BankAccount,
  type KeyedHash,
  type Keyrings,
  type Sealed,
} from './keys';
export {
  createLogger,
  LOG_REDACT_PATHS,
  type DestinationStream,
  type Logger,
  type LoggerOptions,
} from './logging';
export { acceptRequestId, clientIp, REQUEST_ID_HEADER } from './requests';
