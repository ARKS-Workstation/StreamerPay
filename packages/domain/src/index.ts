/**
 * @sp/domain: business rules (attribution, refund eligibility, the message gate) and the
 * shared conventions they rely on: time-ordered IDs, email normalization, keyed hashes, sealing
 * and log redaction.
 */
export { canonicalEmail, normalizeEmail } from './email.js';
export { isUuidv7, uuidv7, uuidv7Time } from './ids.js';
export {
  accountHashCandidates,
  accountMatches,
  canonicalAccount,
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
  seal,
  type KeyedHash,
  type Keyrings,
  type Sealed,
} from './keys.js';
export { createLogger, LOG_REDACT_PATHS } from './logging.js';
