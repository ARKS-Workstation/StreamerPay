import {
  baseEnvironmentSchema,
  companyEnvironmentSchema,
  companyIdentity,
  googleEnvironmentSchema,
  loadEnvironment,
  publicOrigin,
  serviceEnvironmentSchema,
  twitchEnvironmentSchema,
  youTubeEnvironmentSchema,
  type CompanyIdentity,
  type ServiceEnvironment,
} from '@sp/config';
import { loadKeyrings } from '@sp/domain';

let cached: ServiceEnvironment | undefined;

/** The web app's settings, read once, when first needed (not at build time). */
export function webEnvironment(): ServiceEnvironment {
  cached ??= loadEnvironment(serviceEnvironmentSchema);
  return cached;
}

let company: CompanyIdentity | undefined;

/** The company's legal name and postal address, for the public footer (design 7.3). */
export function webCompany(): CompanyIdentity {
  company ??= companyIdentity(loadEnvironment(companyEnvironmentSchema));
  return company;
}

/** PUBLIC_ORIGIN: the one origin a state-changing request may come from (CSRF). */
export function webPublicOrigin(): string {
  return publicOrigin(webEnvironment());
}

/**
 * Everything the web app needs to serve, checked when the server starts (instrumentation), as the
 * api and the worker check theirs: a missing or malformed setting, database CA or key stops the
 * deploy at start-up instead of failing the first request that needs it.
 */
export function checkWebStartup(
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  loadEnvironment(baseEnvironmentSchema, { ...env });
  loadEnvironment(companyEnvironmentSchema, { ...env });
  loadEnvironment(twitchEnvironmentSchema, { ...env });
  loadEnvironment(googleEnvironmentSchema, { ...env });
  loadEnvironment(youTubeEnvironmentSchema, { ...env });
  loadKeyrings(env);
}
