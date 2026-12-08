import {
  loadEnvironment,
  publicOrigin,
  serviceEnvironmentSchema,
  type ServiceEnvironment,
} from '@sp/config';

let cached: ServiceEnvironment | undefined;

/** The web app's settings, read once, when first needed (not at build time). */
export function webEnvironment(): ServiceEnvironment {
  cached ??= loadEnvironment(serviceEnvironmentSchema);
  return cached;
}

/** PUBLIC_ORIGIN: the one origin a state-changing request may come from (CSRF). */
export function webPublicOrigin(): string {
  return publicOrigin(webEnvironment());
}
