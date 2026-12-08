import { describe, expect, it, vi } from 'vitest';

import { createMailDomainChecker, type MailResolver } from './mx';

const dnsError = (code: string) => Object.assign(new Error(code), { code });

function fakeResolver(
  zones: Record<string, { mx?: string[] | string; a?: string[]; aaaa?: string[] }>,
): MailResolver & { calls: string[] } {
  const calls: string[] = [];
  const zone = (domain: string) => {
    const found = zones[domain];
    if (!found) throw dnsError('ENOTFOUND');
    return found;
  };
  return {
    calls,
    resolveMx: async (domain) => {
      calls.push(`mx ${domain}`);
      const { mx } = zone(domain);
      if (mx === undefined) throw dnsError('ENODATA');
      if (typeof mx === 'string') throw dnsError(mx);
      return mx.map((exchange, priority) => ({ exchange, priority }));
    },
    resolve4: async (domain) => {
      calls.push(`a ${domain}`);
      const { a } = zone(domain);
      if (!a) throw dnsError('ENODATA');
      return a;
    },
    resolve6: async (domain) => {
      calls.push(`aaaa ${domain}`);
      const { aaaa } = zone(domain);
      if (!aaaa) throw dnsError('ENODATA');
      return aaaa;
    },
  };
}

describe('the mail-domain check (plan 11.1)', () => {
  const resolver = fakeResolver({
    'gmail.com': { mx: ['gmail-smtp-in.l.google.com'] },
    'ok.example': { mx: ['mx1.ok.example', 'mx2.ok.example'] },
    'null.example': { mx: ['.'] },
    'implicit.example': { a: ['192.0.2.1'] },
    'nothing.example': {},
    'broken.example': { mx: 'ESERVFAIL' },
  });
  const check = createMailDomainChecker({ resolver });

  it('says ok for MX records, or an address record when there is no MX', async () => {
    expect(await check('ok.example')).toBe('ok');
    expect(await check('implicit.example')).toBe('ok');
  });

  it('says no mail for a null MX, a domain with no records, or one that does not exist', async () => {
    expect(await check('null.example')).toBe('no_mail');
    expect(await check('nothing.example')).toBe('no_mail');
    expect(await check('missing.example')).toBe('no_mail');
  });

  it('says unknown when the lookup fails, which keeps the lead', async () => {
    expect(await check('broken.example')).toBe('unknown');
  });

  it('looks each domain up once, sharing a lookup in flight, whatever its case', async () => {
    const counting = fakeResolver({
      'canary.example': { mx: ['mx.canary.example'] },
      'ok.example': { mx: ['mx.ok.example'] },
    });
    const once = createMailDomainChecker({ resolver: counting, canary: 'canary.example' });
    const results = await Promise.all([once('ok.example'), once('OK.example'), once('ok.example')]);
    expect(results).toEqual(['ok', 'ok', 'ok']);
    expect(counting.calls).toEqual(['mx canary.example', 'mx ok.example']);
  });

  it('gives up after the time limit and says unknown', async () => {
    vi.useFakeTimers();
    const slow: MailResolver = {
      resolveMx: () => new Promise(() => undefined),
      resolve4: async () => [],
      resolve6: async () => [],
    };
    const checker = createMailDomainChecker({ resolver: slow, timeoutMs: 2000 });
    const pending = checker('slow.example');
    await vi.advanceTimersByTimeAsync(4000);
    expect(await pending).toBe('unknown');
    expect(await checker.dnsWorks()).toBe(false);
    vi.useRealTimers();
  });

  it('believes "no such domain" only once DNS answers for a domain that takes mail', async () => {
    // A resolver that cannot reach the internet: "not found" for everything.
    const blind = fakeResolver({});
    const checker = createMailDomainChecker({ resolver: blind });
    expect(await checker('gmail.com')).toBe('unknown');
    expect(await checker('ok.example')).toBe('unknown');
    expect(await checker.dnsWorks()).toBe(false);
    expect(await check.dnsWorks()).toBe(true);
  });
});
