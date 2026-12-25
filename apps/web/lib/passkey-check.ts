import { createHash, randomBytes } from 'node:crypto';

import { WEBAUTHN_CHALLENGE_SECONDS } from '@sp/config';
import {
  consumeChallenge,
  founderPasskeys,
  liveFounder,
  recordPasskeyUse,
  signInPasskey,
  storeChallenge,
  writeAudit,
  type Founder,
} from '@sp/db';
import { REQUEST_ID_HEADER } from '@sp/domain';
import {
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
  type AuthenticationResponseJSON,
} from '@simplewebauthn/server';
import { decodeClientDataJSON } from '@simplewebauthn/server/helpers';
import { z } from 'zod';

import type { ConsoleDeps } from './console';
import { errorResponse } from './http';

/** Bytes in the URL-safe base64 of WebAuthn, up to `max` characters. */
export const encoded = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[A-Za-z0-9_-]+$/);

/** What every answer of a passkey has. */
export const credentialFields = {
  id: encoded(1364),
  rawId: encoded(1364),
  type: z.literal('public-key'),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
  clientExtensionResults: z.record(z.string(), z.unknown()),
};

/** A passkey's answer to a challenge of ours, as the browser gives it. */
export const passkeyAnswer = z.object({
  ...credentialFields,
  response: z.object({
    clientDataJSON: encoded(4096),
    authenticatorData: encoded(8192),
    signature: encoded(2048),
    userHandle: encoded(128).optional(),
  }),
});

/** A founder's WebAuthn user handle: the 16 bytes of their account ID. */
export function userHandle(userId: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(Buffer.from(userId.replaceAll('-', ''), 'hex'));
}

/** The challenge a WebAuthn response answers, or null for a client data blob we cannot read. */
export function answeredChallenge(clientDataJSON: string): string | null {
  try {
    const { challenge } = decodeClientDataJSON(clientDataJSON);
    return typeof challenge === 'string' ? challenge : null;
  } catch {
    return null;
  }
}

export const challengeUnusable = (request: Request) =>
  errorResponse(request, 400, 'challenge_unusable', 'This attempt timed out. Start again.');

export const relyingParty = (deps: Pick<ConsoleDeps, 'origin'>) => new URL(deps.origin).hostname;

/**
 * The passkey that answered a challenge of ours, if it is a live founder's and signed for this site
 * with its owner checked; null refuses it. Record its use (`recordPasskeyUse`) with what it was for.
 */
export async function verifiedPasskey(
  deps: Pick<ConsoleDeps, 'sql' | 'origin'>,
  answer: z.infer<typeof passkeyAnswer>,
  challenge: string,
): Promise<{ id: string; userId: string; newCounter: number } | null> {
  const response = answer as AuthenticationResponseJSON;
  const passkey = await signInPasskey(deps.sql, response.id);
  if (!passkey || !(await liveFounder(deps.sql, passkey.userId))) return null;
  const handle = Buffer.from(userHandle(passkey.userId)).toString('base64url');
  if (response.response.userHandle !== undefined && response.response.userHandle !== handle) {
    return null;
  }
  try {
    const { verified, authenticationInfo } = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: deps.origin,
      expectedRPID: relyingParty(deps),
      credential: {
        id: passkey.id,
        publicKey: new Uint8Array(passkey.publicKey),
        counter: passkey.signCount,
        transports: passkey.transports,
      },
      requireUserVerification: true,
    });
    if (!verified) return null;
    return { id: passkey.id, userId: passkey.userId, newCounter: authenticationInfo.newCounter };
  } catch {
    return null;
  }
}

/** A change that a founder confirms with their passkey. */
export interface ConfirmedChange {
  /** What it is, as the audit log calls it: `payout_batch.approve`. */
  action: string;
  /** Everything about it that the founder saw: which batch, how many transfers, how much. */
  input: Readonly<Record<string, string | number | boolean | null>>;
}

/** The change in a form that a challenge can be tied to. */
const bound = ({ action, input }: ConfirmedChange) =>
  `${action}:${createHash('sha256').update(JSON.stringify(input)).digest('hex')}`;

class CounterRefused extends Error {}

const refused = (request: Request) =>
  errorResponse(request, 403, 'passkey_refused', 'That passkey could not confirm this. Try again.');

/**
 * Asks a founder for their passkey once more before money moves (design 8.2, Appendix B 7) or another
 * passkey is let in, so that somebody who finds the console signed in can do neither. Null once it is
 * confirmed; otherwise the answer to send.
 *
 * The same request is made twice. Without `answer` it is refused with 428 and what the passkey has to
 * sign; `confirmedRequest` in the browser gets the signature and sends the change again with it. The
 * challenge is good once, for five minutes, for this founder and for exactly this change: a signature
 * for one batch approves no other, nor the same one with other figures.
 */
export async function askPasskey(
  request: Request,
  deps: Pick<ConsoleDeps, 'sql' | 'origin'>,
  founder: Founder,
  change: ConfirmedChange,
  answer: z.infer<typeof passkeyAnswer> | undefined,
  now: Date,
): Promise<Response | null> {
  const { userId } = founder;
  if (!answer) {
    const passkeys = await founderPasskeys(deps.sql, userId);
    const options = await generateAuthenticationOptions({
      rpID: relyingParty(deps),
      challenge: randomBytes(32),
      timeout: WEBAUTHN_CHALLENGE_SECONDS * 1000,
      userVerification: 'required',
      allowCredentials: passkeys.map(({ id, transports }) => ({ id, transports })),
    });
    const { challenge } = options;
    const action = bound(change);
    await storeChallenge(deps.sql, { challenge, purpose: 'confirmation', userId, action, now });
    const error = {
      code: 'passkey_needed',
      message: 'Confirm this with your passkey.',
      requestId: request.headers.get(REQUEST_ID_HEADER) ?? '',
      options,
    };
    return Response.json({ error }, { status: 428, headers: { 'Cache-Control': 'no-store' } });
  }

  const challenge = answeredChallenge(answer.response.clientDataJSON);
  const asked = challenge ? await consumeChallenge(deps.sql, challenge, 'confirmation', now) : null;
  if (!challenge || asked?.userId !== userId || asked.action !== bound(change)) {
    return challengeUnusable(request);
  }
  const passkey = await verifiedPasskey(deps, answer, challenge);
  if (passkey?.userId !== userId) return refused(request);
  try {
    await deps.sql.begin(async (tx) => {
      if (!(await recordPasskeyUse(tx, passkey.id, passkey.newCounter, now))) {
        throw new CounterRefused();
      }
      await writeAudit(
        tx,
        {
          actor: `founder:${userId}`,
          action: 'console.passkey.confirm',
          entity: `founder:${userId}`,
          after: { passkey: passkey.id, for: change.action, ...change.input },
        },
        now,
      );
    });
  } catch (error) {
    if (error instanceof CounterRefused) return refused(request);
    throw error;
  }
  return null;
}
