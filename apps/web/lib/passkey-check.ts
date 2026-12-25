import { createHash, randomBytes } from 'node:crypto';

import { WEBAUTHN_CHALLENGE_SECONDS } from '@sp/config';
import {
  consumeChallenge,
  founderPasskeys,
  recordPasskeyUse,
  storeChallenge,
  writeAudit,
  type Founder,
} from '@sp/db';
import { REQUEST_ID_HEADER } from '@sp/domain';
import { generateAuthenticationOptions } from '@simplewebauthn/server';
import type { z } from 'zod';

import {
  answeredChallenge,
  challengeUnusable,
  relyingParty,
  verifiedPasskey,
  type ConsoleDeps,
  type passkeyAnswer,
} from './console';
import { errorResponse } from './http';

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
 * Asks a founder for their passkey once more before money moves (design 8.2, Appendix B 7), so that
 * somebody who finds the console signed in approves nothing. Null once it is confirmed; otherwise the
 * answer to send.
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
