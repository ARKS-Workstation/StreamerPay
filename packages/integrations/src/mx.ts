import { promises as dns } from 'node:dns';

import type { MailDomain } from '@sp/domain';

/** The DNS calls the mail check makes; `node:dns`'s by default, a fake in tests. */
export interface MailResolver {
  resolveMx(domain: string): Promise<{ exchange: string; priority: number }[]>;
  resolve4(domain: string): Promise<string[]>;
  resolve6(domain: string): Promise<string[]>;
}

/** DNS answers that mean "no such record", as opposed to a lookup that failed. */
const NO_RECORD = new Set(['ENODATA', 'ENOTFOUND', 'NXDOMAIN']);

const code = (error: unknown) => (error as { code?: unknown } | null)?.code;

class TimedOut extends Error {}

function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new TimedOut()), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** A mail-domain check, and whether DNS answered at all (its canary). */
export interface MailDomainChecker {
  (domain: string): Promise<MailDomain>;
  /** False when DNS gave no good answer for the canary: every result is then `unknown`. */
  dnsWorks(): Promise<boolean>;
}

/**
 * Whether a domain takes mail (plan 11.1): its MX records, or with none, an address record (the
 * implicit MX of RFC 5321). A null MX (RFC 7505: one record, exchange ".") or a domain that does
 * not exist takes no mail. A lookup that fails or takes longer than `timeoutMs` says `unknown`,
 * which keeps the lead. Each domain is looked up once per checker; concurrent calls share it.
 *
 * "No such domain" is believed only once a domain that certainly takes mail (`canary`) resolves:
 * a resolver that cannot reach the internet answers "not found" for everything, and that must not
 * turn every lead away.
 */
export function createMailDomainChecker(
  options: { resolver?: MailResolver; timeoutMs?: number; canary?: string } = {},
): MailDomainChecker {
  const resolver = options.resolver ?? dns;
  const timeoutMs = options.timeoutMs ?? 5000;
  const canary = options.canary ?? 'gmail.com';
  const cache = new Map<string, Promise<MailDomain>>();
  let healthy: Promise<boolean> | undefined;
  const hasAddress = async (domain: string): Promise<boolean> => {
    for (const lookup of [resolver.resolve4, resolver.resolve6]) {
      try {
        if ((await within(lookup.call(resolver, domain), timeoutMs)).length > 0) return true;
      } catch (error) {
        if (!NO_RECORD.has(String(code(error)))) throw error;
      }
    }
    return false;
  };

  const check = async (domain: string): Promise<MailDomain> => {
    try {
      const records = await within(resolver.resolveMx(domain), timeoutMs);
      if (records.length === 1 && ['', '.'].includes(records[0]?.exchange ?? '')) return 'no_mail';
      if (records.length > 0) return 'ok';
      return (await hasAddress(domain)) ? 'ok' : 'no_mail';
    } catch (error) {
      if (error instanceof TimedOut) return 'unknown';
      if (code(error) === 'ENOTFOUND' || code(error) === 'NXDOMAIN') return 'no_mail';
      if (code(error) === 'ENODATA') {
        try {
          return (await hasAddress(domain)) ? 'ok' : 'no_mail';
        } catch {
          return 'unknown';
        }
      }
      return 'unknown';
    }
  };

  const dnsWorks = () => {
    healthy ??= check(canary).then((result) => result === 'ok');
    return healthy;
  };

  const lookup = (domain: string) => {
    const key = domain.toLowerCase();
    let pending = cache.get(key);
    if (!pending) {
      pending = dnsWorks().then((works) => (works ? check(key) : 'unknown'));
      cache.set(key, pending);
    }
    return pending;
  };
  return Object.assign(lookup, { dnsWorks });
}
