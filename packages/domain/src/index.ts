/**
 * @sp/domain: business rules (attribution, refund eligibility, the message gate) and the
 * shared conventions they rely on: time-ordered IDs and email normalization.
 */
export { canonicalEmail, normalizeEmail } from './email.js';
export { isUuidv7, uuidv7, uuidv7Time } from './ids.js';
