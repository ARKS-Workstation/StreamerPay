import type { DeviceCodeRequest, Eula, TokenRequest, TokenResponse } from '@sp/api-contract';
import { DEVICE_CODE_POLL_SECONDS, DEVICE_CODE_SECONDS } from '@sp/config';
import {
  agreeToGameLicence,
  consumeActivation,
  pollActivation,
  startActivation,
  type ApprovedActivation,
} from '@sp/db';
import { ACTIVATE_PATH } from '@sp/domain';
import type { FastifyRequest } from 'fastify';
import type postgres from 'postgres';

import { ApiError } from '../errors';
import { rateLimited } from '../rate-limit';
import { gameError } from './errors';
import { notAgreed } from './eula';
import type { GameApi } from './scope';

export interface ActivationOptions {
  /** PUBLIC_ORIGIN, where the activation page is. */
  publicOrigin: string;
  /** The licence agreement in force: a game gets its first licence only once it was accepted. */
  eula: Eula;
  /**
   * Makes the first tokens of an approved activation, or says why its licence gives none (plan
   * 8.3). In the poll's own transaction, so the code is used up exactly when the tokens are made.
   */
  issueTokens: (
    tx: postgres.TransactionSql,
    activation: ApprovedActivation,
    request: TokenRequest,
  ) => Promise<TokenResponse | ApiError>;
  /** The current time; tests move it. */
  clock?: () => Date;
}

/** The operations that activate a game on a device (RFC 8628, plan 8.2). */
export function activationOperations({
  publicOrigin,
  eula,
  issueTokens,
  clock = () => new Date(),
}: ActivationOptions) {
  return (api: GameApi): void => {
    api.on('createDeviceCode', {
      before: [rateLimited('device_code.create', installOf)],
      handle: async ({ db, body }) => {
        const codes = await startActivation(
          db,
          {
            game: body.game,
            installId: body.install_id,
            platform: body.platform,
            deviceName: body.device_name,
          },
          clock(),
        );
        if (!codes) return gameError('game_not_found');
        return {
          device_code: codes.deviceCode,
          user_code: codes.userCode,
          verification_uri: new URL(ACTIVATE_PATH, publicOrigin).href,
          expires_in: DEVICE_CODE_SECONDS,
          interval: DEVICE_CODE_POLL_SECONDS,
          eula,
        };
      },
    });

    api.on('exchangeDeviceCode', {
      before: [limitPolls],
      // Refusals are returned, not thrown: a poll that came too soon still counts as one.
      handle: async ({ db, body }) => {
        const poll = await pollActivation(
          db,
          { deviceCode: body.device_code, installId: body.install_id },
          clock(),
        );
        switch (poll.status) {
          case 'pending':
            return notAgreed(body.eula_version, eula) ?? gameError('authorization_pending');
          case 'slow_down':
            return gameError('slow_down', { retryAfterSeconds: poll.retryAfterSeconds });
          case 'expired':
            return gameError('expired_token');
          case 'denied':
            return gameError('access_denied');
          case 'unknown':
            return gameError('invalid_grant');
          case 'approved': {
            const refusal = notAgreed(body.eula_version, eula);
            if (refusal) return refusal;
            const tokens = await issueTokens(db, poll.activation, body);
            // A licence on hold may come back, so its code is not used up.
            if (tokens instanceof ApiError) return tokens;
            await consumeActivation(db, poll.activation.id);
            await agreeToGameLicence(db, {
              ...poll.activation,
              version: eula.version,
              now: clock(),
            });
            return tokens;
          }
        }
      },
    });
  };
}

const installOf = (request: FastifyRequest): string =>
  (request.body as DeviceCodeRequest).install_id.toLowerCase();

/** One address over its limit is told what RFC 8628 has a game understand (plan 3.10). */
async function limitPolls(request: FastifyRequest): Promise<void> {
  const limiter = request.server.rateLimiter;
  if (!limiter) throw new Error('the game API needs a rate limiter: pass one to buildServer');
  const result = await limiter.check('device_code.poll', { ip: request.clientIp });
  if (!result.allowed) {
    throw gameError('slow_down', { retryAfterSeconds: result.retryAfterSeconds });
  }
}
