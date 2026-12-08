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
} from './terms.js';
export {
  EnvironmentError,
  baseEnvironmentSchema,
  loadEnvironment,
  type BaseEnvironment,
} from './environment.js';
