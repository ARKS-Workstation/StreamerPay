import { loadEnvironment, serviceEnvironmentSchema, type ServiceEnvironment } from '@sp/config';

let cached: ServiceEnvironment | undefined;

/** The web app's settings, read once, when first needed (not at build time). */
export function webEnvironment(): ServiceEnvironment {
  cached ??= loadEnvironment(serviceEnvironmentSchema);
  return cached;
}
