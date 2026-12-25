import { Type, type Static } from 'typebox';

import { strings } from './schema';

/**
 * Every error the game API answers with: its HTTP status, and what it means for the game. The codes
 * are part of the contract. New ones may be added, so a game treats a code it does not know by its
 * status.
 */
export const GAME_ERRORS = {
  invalid_request: {
    status: 400,
    message: 'body/game must match pattern',
    meaning: 'A field is missing or malformed. Do not repeat the request as it is.',
  },
  authorization_pending: {
    status: 400,
    message: 'Nobody has approved this code yet.',
    meaning: 'RFC 8628. Nobody has approved the code yet. Poll again after `interval` seconds.',
  },
  slow_down: {
    status: 400,
    message: 'Polling too fast. Wait longer between polls.',
    meaning:
      'RFC 8628. The game polls too fast. Add 5 seconds to the interval for this and every later ' +
      'poll. `Retry-After` says how long to wait now.',
  },
  expired_token: {
    status: 400,
    message: 'This code has expired. Ask for a new one.',
    meaning: 'RFC 8628. The code has expired. Start a new activation.',
  },
  access_denied: {
    status: 400,
    message: 'The request was turned down.',
    meaning:
      'RFC 8628. The person chose "That\'s not me". Stop polling, and let the player start again.',
  },
  invalid_grant: {
    status: 400,
    message: 'This code or token no longer works. Activate the game again.',
    meaning:
      'RFC 6749. The device code or refresh token is unknown, already used, expired, revoked, or ' +
      'belongs to another install. Start a new activation. If the licence token gets ' +
      '`licence_revoked` as well, the device was removed: let the session that is running finish, ' +
      'then forget that token too. Otherwise it still lets the player play until it expires.',
  },
  refresh_token_reused: {
    status: 400,
    message: 'This refresh token was replaced, and the one after it has been used.',
    meaning:
      'Another computer goes on with a copy of this install, after a move to a new one or from a ' +
      'backup, or somebody has stolen the token. The server has removed the device, and with it ' +
      'every token of both. Let the session that is running finish, then forget the tokens and make ' +
      'a new install ID for the next activation, so that each computer is a device of its own.',
  },
  licence_required: {
    status: 401,
    message: 'Send a licence token.',
    meaning: 'The request has no licence token. Send it as `Authorization: Bearer <token>`.',
  },
  licence_invalid: {
    status: 401,
    message: 'This licence token is not valid.',
    meaning:
      'The token is malformed, or was not signed for this API. Refresh it; if that fails, start a ' +
      'new activation.',
  },
  licence_expired: {
    status: 401,
    message: 'This licence token has expired.',
    meaning: 'Refresh the token, then repeat the request.',
  },
  licence_revoked: {
    status: 401,
    message: 'This licence token was revoked.',
    meaning:
      'The device was removed, or the token was withdrawn. Refresh it once. If that fails with ' +
      '`invalid_grant`, let the session that is running finish, then forget the licence token: the ' +
      'next start asks for an activation.',
  },
  licence_suspended: {
    status: 403,
    message: 'This licence is on hold.',
    meaning:
      'The payment for this copy is disputed. The refresh token is kept, so try again later. The ' +
      'player can play until the licence token expires.',
  },
  licence_ended: {
    status: 403,
    message: 'This licence has ended.',
    meaning:
      'The copy was refunded, or the licence was withdrawn. Refresh the token once: a player who ' +
      'has another copy of the game goes on with that one. If the refresh gets this answer, let the ' +
      'session that is running finish, then forget the licence token: the next start asks for an ' +
      'activation. Keep the refresh token and try it at each start, since a refund can fail, and ' +
      'then the licence comes back.',
  },
  wrong_game: {
    status: 403,
    message: 'This licence is for another game.',
    meaning: 'The licence token belongs to another game than the one asked about.',
  },
  wrong_licence_kind: {
    status: 403,
    message: 'This licence does not include that.',
    meaning:
      'The licence is of the wrong kind: the badge and the chapters need a `creator` licence, the ' +
      '`playtest` channel a `playtest` one, and the `early` channel a proven seller who asked for ' +
      'it. After a channel, ask for `stable`.',
  },
  eula_required: {
    status: 403,
    message: 'Accept the licence agreement first.',
    meaning:
      'The request names no accepted EULA. Show the one that `eula` named when the activation ' +
      'started, and send its version as `eula_version` once the player accepts it.',
  },
  eula_outdated: {
    status: 403,
    message: 'That is not the licence agreement in force. Accept the current one.',
    meaning:
      'The player accepted another version of the EULA than the one in force. Start a new ' +
      'activation: `eula` names the current one. Show it, and send its version.',
  },
  game_not_found: {
    status: 404,
    message: 'No such game.',
    meaning: 'No game has this ID.',
  },
  release_not_found: {
    status: 404,
    message: 'No such release.',
    meaning:
      'Nothing is published for this platform and channel, or another version has taken the place ' +
      'of the one asked for, or its file is being checked again. Keep the version that is running, ' +
      'and ask for the manifest again.',
  },
  session_not_found: {
    status: 404,
    message: 'No such session.',
    meaning:
      'This licence has no session with this ID. Keep its minutes, and send them as an offline ' +
      'session.',
  },
  session_conflict: {
    status: 409,
    message: 'This session ID is already in use.',
    meaning:
      'The session ID belongs to another session, or the session has already ended. Start a new ' +
      'session with a new ID.',
  },
  idempotency_in_progress: {
    status: 409,
    message: 'The first request with this key is still running.',
    meaning:
      'The first request with this `Idempotency-Key` is still running. Repeat this one, unchanged, ' +
      'after `Retry-After` seconds.',
  },
  payload_too_large: {
    status: 413,
    message: 'Request body is too large',
    meaning: 'The body is too large. Send fewer items at a time.',
  },
  unsupported_media_type: {
    status: 415,
    message: 'Unsupported Media Type',
    meaning: 'Send the body as `application/json`.',
  },
  idempotency_key_reused: {
    status: 422,
    message: 'This Idempotency-Key was used for a different request.',
    meaning:
      'The `Idempotency-Key` was already used with another body. Nothing was done. Use a new key ' +
      'for a new request.',
  },
  rate_limited: {
    status: 429,
    message: 'Too many requests. Please try again later.',
    meaning: 'Too many requests. Wait `Retry-After` seconds, then repeat the request.',
  },
  internal_error: {
    status: 500,
    message: 'Something went wrong on our side.',
    meaning: 'Something failed on our side. Repeat the request later, waiting longer each time.',
  },
} as const satisfies Record<string, { status: number; message: string; meaning: string }>;

export type GameErrorCode = keyof typeof GAME_ERRORS;

export const GAME_ERROR_CODES = Object.keys(GAME_ERRORS) as GameErrorCode[];

const meanings = GAME_ERROR_CODES.map(
  (code) => `| \`${code}\` | ${GAME_ERRORS[code].status} | ${GAME_ERRORS[code].meaning} |`,
);

export const ErrorCode = strings(GAME_ERROR_CODES, {
  title: 'ErrorCode',
  description: [
    'What went wrong. New codes may be added: treat a code you do not know by its HTTP status.',
    '',
    '| Code | Status | What it means for the game |',
    '|---|---|---|',
    ...meanings,
  ].join('\n'),
});

/** The one error body every StreamerPay API answers with. */
export const ErrorResponse = Type.Object(
  {
    error: Type.Object({
      code: ErrorCode,
      message: Type.String({
        description: 'For a developer or a log, in English. Never show it to a player.',
      }),
      requestId: Type.String({
        description: 'The same as the `X-Request-Id` header. Quote it when reporting a problem.',
      }),
    }),
  },
  { title: 'ErrorResponse' },
);
export type ErrorResponse = Static<typeof ErrorResponse>;
