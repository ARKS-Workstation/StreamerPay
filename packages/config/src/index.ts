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
  EnvironmentError,
  baseEnvironmentSchema,
  loadEnvironment,
  serviceEnvironmentSchema,
  type BaseEnvironment,
  type ServiceEnvironment,
} from './environment';
export { ROUTE_LIMITS, type Limit, type RateLimitedRoute, type RouteLimits } from './rate-limits';
