import { DISPOSABLE_DOMAINS } from './disposable-domains';

/**
 * Throwaway email addresses (plan 9.5, T57): `@sp/domain/disposable`. On its own, because the list
 * is long and only the notify-me form needs it.
 */
let domains: ReadonlySet<string> | undefined;

/** Whether an address belongs to a throwaway email service, or to any name under one. */
export function isDisposableEmail(address: string): boolean {
  const known = (domains ??= new Set(DISPOSABLE_DOMAINS.trim().split('\n')));
  const domain = address
    .slice(address.lastIndexOf('@') + 1)
    .trim()
    .toLowerCase();
  const labels = domain.split('.');
  return labels.some((_, index) => known.has(labels.slice(index).join('.')));
}
