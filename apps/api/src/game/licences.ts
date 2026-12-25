import type { Eula, TokenRefreshRequest, TokenResponse } from '@sp/api-contract';
import { LICENCE_TOKEN_DAYS } from '@sp/config';
import {
  agreeToGameLicence,
  giveFirstLicence,
  readTokenLicence,
  refreshLicence,
  type GivenLicence,
  type LicenceResult,
} from '@sp/db';
import { signLicenceToken, verifyLicenceToken, type LicenceKeys } from '@sp/domain/game';
import type { FastifyRequest } from 'fastify';
import type postgres from 'postgres';

import type { ApiError } from '../errors';
import { rateLimited } from '../rate-limit';
import type { ActivationOptions } from './activation';
import { gameError } from './errors';
import type { GameApi, LicenceReader } from './scope';

/** Licence tokens on the game API (plan 8.3): giving them, exchanging them, and checking them. */

export interface LicenceOptions {
  keys: LicenceKeys;
  /** The current time; tests move it. */
  clock?: () => Date;
}

const now = () => new Date();

/** The first tokens of an approved activation, for `activationOperations`. */
export const firstTokens =
  ({ keys, clock = now }: LicenceOptions): ActivationOptions['issueTokens'] =>
  async (tx, activation) => {
    const result = await giveFirstLicence(tx, activation, keys.key.kid, clock());
    return answer(result, keys);
  };

/** The operation that exchanges a refresh token for the next tokens. */
export function licenceOperations({ keys, clock = now, eula }: LicenceOptions & { eula: Eula }) {
  return (api: GameApi): void => {
    api.on('refreshLicence', {
      before: [rateLimited('token.refresh', installOf)],
      // A refusal is returned, not thrown: a stolen token has removed the device, and that stays.
      handle: async ({ db, body, request }) => {
        const result = await refreshLicence(
          db,
          { refreshToken: body.refresh_token, installId: body.install_id },
          keys.key.kid,
          clock(),
        );
        if (result.status === 'stolen') {
          request.log.warn(
            { deviceId: result.deviceId },
            'a replaced refresh token was used: the device is removed, with every token of it',
          );
        }
        // A player who has not accepted a newer version plays on under the older one (Game Licence
        // 17.3), so this only takes note of one who has.
        if (result.status === 'given' && body.eula_version === eula.version) {
          await agreeToGameLicence(db, { ...result.licence, version: eula.version, now: clock() });
        }
        return answer(result, keys);
      },
    });
  };
}

const installOf = (request: FastifyRequest): string =>
  (request.body as TokenRefreshRequest).install_id.toLowerCase();

/** The tokens as the contract gives them, or why there are none. */
function answer(result: LicenceResult, keys: LicenceKeys): TokenResponse | ApiError {
  switch (result.status) {
    case 'given':
      return {
        token_type: 'Bearer',
        licence_token: sign(result.licence, keys),
        expires_in: LICENCE_TOKEN_DAYS * 86_400,
        refresh_token: result.licence.refreshToken,
      };
    case 'ended':
      return gameError('licence_ended');
    case 'suspended':
      return gameError('licence_suspended');
    case 'refused':
      return gameError('invalid_grant');
    // Said to a thief as well, who learns nothing from it. The game needs it: this may be one of two
    // computers with the same install, and each has to become a device of its own.
    case 'stolen':
      return gameError('refresh_token_reused');
  }
}

const sign = ({ refreshToken: _, ...licence }: GivenLicence, { key, issuer }: LicenceKeys) =>
  signLicenceToken({ ...licence, issuer }, key);

/**
 * Checks `Authorization: Bearer <licence token>`. The signature and the expiry say that the token
 * was given, and the database whether it still counts: the player may have removed the device, or
 * had a refund. Everything a handler hears of the licence comes from the database.
 */
export const licenceReader =
  ({ sql, keys, clock = now }: LicenceOptions & { sql: postgres.Sql }): LicenceReader =>
  async (request) => {
    const { authorization } = request.headers;
    if (authorization === undefined) return null;
    const [, token] = /^Bearer +([^ ]+) *$/i.exec(authorization) ?? [];
    if (!token) throw gameError('licence_invalid');
    const at = clock();
    const verdict = verifyLicenceToken(token, {
      trusted: keys.trusted,
      issuer: keys.issuer,
      now: at,
    });
    if (!verdict.ok) {
      throw gameError(verdict.reason === 'expired' ? 'licence_expired' : 'licence_invalid');
    }
    const tokenId = verdict.claims.jti;
    const licence = await readTokenLicence(sql, tokenId, at);
    if (!licence) throw gameError('licence_invalid');
    const { status, ...holder } = licence;
    if (status === 'ended') throw gameError('licence_ended');
    if (status === 'revoked') throw gameError('licence_revoked');
    if (status === 'suspended') throw gameError('licence_suspended');
    return { tokenId, ...holder };
  };
