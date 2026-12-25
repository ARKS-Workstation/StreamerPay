import {
  assetsEnvironmentSchema,
  baseEnvironmentSchema,
  buildsEnvironmentSchema,
  claudeEnvironmentSchema,
  crashLogsEnvironmentSchema,
  founderCallEnvironmentSchema,
  googleEnvironmentSchema,
  loadEnvironment,
  ourHosts,
  publicOrigin,
  serviceEnvironmentSchema,
  siteCompany,
  siteCompanyEnvironmentSchema,
  stripeEnvironmentSchema,
  turnstileEnvironmentSchema,
  twitchEnvironmentSchema,
  youTubeEnvironmentSchema,
  type ServiceEnvironment,
  type SiteCompany,
} from '@sp/config';
import { loadKeyrings } from '@sp/domain';

let cached: ServiceEnvironment | undefined;

/** The web app's settings, read once, when first needed (not at build time). */
export function webEnvironment(): ServiceEnvironment {
  cached ??= loadEnvironment(serviceEnvironmentSchema);
  return cached;
}

let company: SiteCompany | undefined;

/** The company as the footer, About, Contact and the legal texts show it (design 7.3). */
export function webCompany(): SiteCompany {
  company ??= siteCompany(loadEnvironment(siteCompanyEnvironmentSchema));
  return company;
}

/** PUBLIC_ORIGIN: the one origin a state-changing request may come from (CSRF). */
export function webPublicOrigin(): string {
  return publicOrigin(webEnvironment());
}

/** Where a creator books a call with a founder (plan 9.1, T35); null while there is no such page. */
export const founderCallUrl = (): string | null =>
  loadEnvironment(founderCallEnvironmentSchema).FOUNDER_CALL_URL ?? null;

/** The hosts that are ours: the only ones that a link in an email of ours may lead to (11.5). */
export function webOurHosts(): string[] {
  return ourHosts(webEnvironment());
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
  loadEnvironment(siteCompanyEnvironmentSchema, { ...env });
  loadEnvironment(twitchEnvironmentSchema, { ...env });
  loadEnvironment(googleEnvironmentSchema, { ...env });
  loadEnvironment(youTubeEnvironmentSchema, { ...env });
  loadEnvironment(assetsEnvironmentSchema, { ...env });
  loadEnvironment(turnstileEnvironmentSchema, { ...env });
  loadEnvironment(buildsEnvironmentSchema, { ...env });
  loadEnvironment(crashLogsEnvironmentSchema, { ...env });
  loadEnvironment(claudeEnvironmentSchema, { ...env });
  loadEnvironment(founderCallEnvironmentSchema, { ...env });
  loadEnvironment(stripeEnvironmentSchema, { ...env });
  loadKeyrings(env);
}
