import { createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { TrustedKeys } from '@sp/domain';
import { verifyLicenceToken } from '@sp/domain/game';
import { describe, expect, it } from 'vitest';

import { VECTORS_DIR } from './cli';
import type { Vectors } from './vectors';

const file = <Name extends keyof Vectors>(name: Name) =>
  JSON.parse(readFileSync(join(VECTORS_DIR, name), 'utf8')) as Vectors[Name];

describe('the TypeScript licence token library against the vectors (plan 8.3)', () => {
  const { keys } = file('TEST-keys.json');
  const { cases, now, trusted_kids, expected } = file('TEST-licence-tokens.json');
  const trusted = new TrustedKeys(
    trusted_kids.map((kid) => {
      const pem = keys.find((key) => key.kid === kid)?.public_pem;
      if (!pem) throw new Error(`no test key ${kid}`);
      return { kid, publicKey: createPublicKey(pem) };
    }),
  );

  it.each(cases.map((one) => [one.name, one] as const))('%s', (_name, one) => {
    const verdict = verifyLicenceToken(one.jwt_parts.join('.'), {
      trusted,
      issuer: expected.iss,
      now: new Date(now * 1000),
      game: expected.game,
      installId: expected.install_id,
    });
    expect(verdict).toEqual(
      one.accept ? { ok: true, claims: one.claims } : { ok: false, reason: one.reason },
    );
  });
});
