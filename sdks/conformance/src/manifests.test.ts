import { createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { TrustedKeys } from '@sp/domain';
import { acceptManifest, type ReleaseTarget } from '@sp/domain/game';
import { describe, expect, it } from 'vitest';

import { VECTORS_DIR } from './cli';
import type { Vectors } from './vectors';

const file = <Name extends keyof Vectors>(name: Name) =>
  JSON.parse(readFileSync(join(VECTORS_DIR, name), 'utf8')) as Vectors[Name];

const { keys } = file('TEST-keys.json');
const trustedKeys = (kids: readonly string[]) =>
  new TrustedKeys(
    kids.map((kid) => {
      const pem = keys.find((key) => key.kid === kid)?.public_pem;
      if (!pem) throw new Error(`no test key ${kid}`);
      return { kid, publicKey: createPublicKey(pem) };
    }),
  );

describe('the TypeScript manifest library against the vectors (plan 8.4)', () => {
  const { cases, now, trusted_kids, asked_for } = file('TEST-manifests.json');
  const trusted = trustedKeys(trusted_kids);

  it.each(cases.map((one) => [one.name, one] as const))('AT-32 %s', (_name, one) => {
    const verdict = acceptManifest(one.signed, {
      trusted,
      target: asked_for as ReleaseTarget,
      now: new Date(now),
      lastSeq: null,
    });
    expect(verdict).toEqual(
      one.accept ? { ok: true, manifest: one.manifest } : { ok: false, reason: one.reason },
    );
  });
});

describe('the TypeScript manifest library against the sequences (plan 8.4)', () => {
  const { scenarios, now, trusted_kids } = file('TEST-manifest-sequences.json');
  const trusted = trustedKeys(trusted_kids);

  it.each(scenarios.map((one) => [one.name, one.steps] as const))('AT-33 %s', (_name, steps) => {
    const remembered = new Map<string, number>();
    for (const [i, step] of steps.entries()) {
      const target = step.asked_for as ReleaseTarget;
      const place = Object.values(target).join('/');
      const verdict = acceptManifest(step.signed, {
        trusted,
        target,
        now: new Date(now),
        lastSeq: remembered.get(place) ?? null,
      });
      if (verdict.ok) remembered.set(place, verdict.manifest.manifest_seq);
      expect({ step: i, accept: verdict.ok, last: remembered.get(place) }).toEqual({
        step: i,
        accept: step.accept,
        last: step.last_seq,
      });
      if (!verdict.ok) expect(verdict.reason).toBe(step.reason);
    }
  });
});
