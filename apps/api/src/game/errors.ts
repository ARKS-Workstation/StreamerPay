import { GAME_ERRORS, type GameErrorCode } from '@sp/api-contract';

import { ApiError } from '../errors';

/** One of the contract's errors, with its status, and its message unless another says more. */
export function gameError(
  code: GameErrorCode,
  options: { message?: string; retryAfterSeconds?: number } = {},
): ApiError {
  const { status, message } = GAME_ERRORS[code];
  return new ApiError(status, code, options.message ?? message, options.retryAfterSeconds);
}
