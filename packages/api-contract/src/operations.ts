import {
  BADGE_OPACITY,
  BADGE_POLL_SECONDS,
  CHAPTER_EVENTS_PER_LICENCE,
  DEVICE_CODE_POLL_SECONDS,
  DEVICE_CODE_SECONDS,
  HEARTBEAT_SECONDS,
  LICENCE_REFRESH_AFTER_HOURS,
  LICENCE_TOKEN_DAYS,
  MAX_ACTIVE_DEVICES,
  OFFLINE_QUEUE_DAYS,
  REFRESH_TOKEN_DAYS,
} from '@sp/config';
import { Type, type Static, type TObject, type TSchema } from 'typebox';

import {
  DeviceCodeRequest,
  DeviceCodeResponse,
  TokenRefreshRequest,
  TokenRequest,
  TokenResponse,
} from './activation';
import { BadgeCursor, BadgeEventsResponse, BadgeSettings } from './badge';
import type { GameErrorCode } from './errors';
import {
  CrashReportRequest,
  CrashReportResponse,
  EventBatchRequest,
  EventBatchResponse,
  HeartbeatRequest,
  PlaySession,
  SessionBatchRequest,
  SessionBatchResponse,
  SessionEndRequest,
  SessionStartRequest,
} from './play';
import { DownloadRequest, DownloadResponse, SignedManifest } from './releases';
import { Channel, described, GameId, Platform, Uuid, Version } from './schema';

/**
 * Who may call an operation (plan 8.2 Auth).
 *
 * - `none`: the request itself carries its credential, or needs none: a game and install ID, a
 *   device code, a refresh token.
 * - `licence`: a licence token of any kind.
 * - `creator_licence`: a licence token of kind `creator`.
 * - `licence_optional`: a licence token, or only the install ID before the game is activated.
 */
export type OperationAuth = 'none' | 'licence' | 'creator_licence' | 'licence_optional';

export type OperationTag = 'Activation' | 'Updates' | 'Playtime' | 'Crashes' | 'Badge';

export interface GameOperation {
  method: 'GET' | 'POST';
  /** The full path, with parameters in braces as OpenAPI writes them. */
  path: `/v1/game/${string}`;
  tag: OperationTag;
  summary: string;
  description: string;
  auth: OperationAuth;
  params?: TObject;
  query?: TObject;
  body?: TObject;
  response: TSchema;
  /** Beyond the errors every operation can answer with (`COMMON_ERRORS`, `POST_ERRORS`, ...). */
  errors: readonly GameErrorCode[];
  example: { params?: object; query?: object; body?: object; response: object };
}

const operation = <const Operation extends GameOperation>(definition: Operation): Operation =>
  definition;

// Placeholders for the examples. They are not real codes, tokens or keys, and look it.
const EXAMPLE = {
  install: '7f9c24e8-3b1a-4c7d-9e52-0a6b8c4d1f30',
  session: '2c5ea4c0-4067-4a1b-8f3e-5d9b7a6c1e42',
  event: 'b3f1c9d2-58a7-4e06-9c14-7d2a0f6b8e53',
  crash: 'e8d4a1f6-9b27-4c35-8a60-1f7c3e5d9b24',
  deviceCode: 'example.device.code',
  refresh: 'example.refresh.refresh',
  licence: 'header.payload.signature',
  eula: '1.2.0',
  hash: 'ab'.repeat(32),
} as const;

/** Every operation of plan 8.2, by its OpenAPI `operationId`. */
export const GAME_OPERATIONS = {
  createDeviceCode: operation({
    method: 'POST',
    path: '/v1/game/device-codes',
    tag: 'Activation',
    summary: 'Start an activation',
    description: [
      'Starts the device flow of RFC 8628. Show the player the user code and the address, then ' +
        'poll `POST /v1/game/token` with the device code.',
      '',
      `Both codes work for ${DEVICE_CODE_SECONDS / 60} minutes. The player signs in on the ` +
        'activation page, types the user code, sees the game, platform and device name, and ' +
        'approves or turns down the request.',
      '',
      'First let the player accept the licence agreement that `eula` names, unless they have ' +
        'accepted that version on this install already: without it, no poll gives tokens.',
    ].join('\n'),
    auth: 'none',
    body: DeviceCodeRequest,
    response: DeviceCodeResponse,
    errors: ['game_not_found'],
    example: {
      body: {
        game: 'horror',
        install_id: EXAMPLE.install,
        platform: 'windows',
        device_name: 'Living room PC',
      },
      response: {
        device_code: EXAMPLE.deviceCode,
        user_code: 'WDJBMJHT',
        verification_uri: 'https://streamerpay.example/activate',
        expires_in: DEVICE_CODE_SECONDS,
        interval: DEVICE_CODE_POLL_SECONDS,
        eula: { version: EXAMPLE.eula, url: 'https://streamerpay.example/terms/game-licence' },
      },
    },
  }),

  exchangeDeviceCode: operation({
    method: 'POST',
    path: '/v1/game/token',
    tag: 'Activation',
    summary: 'Poll for the approval',
    description: [
      'Answers `authorization_pending` until a person decides, then gives the first licence token ' +
        'and refresh token, once.',
      '',
      '- Wait `interval` seconds between two polls. On `slow_down`, add 5 seconds to the interval ' +
        'and keep the longer one.',
      '- Send the same `Idempotency-Key` with every poll of one device code. If the answer with ' +
        'the tokens is lost on the way, the next poll gets it again.',
      '- `eula_version` is the version of the EULA the player accepted in the game. Without it the ' +
        'answer is `eula_required`, and with one that is not in force `eula_outdated`: on the ' +
        'first poll, so that nobody approves a device that then gets no licence. Neither uses the ' +
        'code up.',
      `- A licence covers at most ${MAX_ACTIVE_DEVICES} devices at a time. The activation page ` +
        'handles that: the player removes a device there, and the poll goes on.',
    ].join('\n'),
    auth: 'none',
    body: TokenRequest,
    response: TokenResponse,
    errors: [
      'authorization_pending',
      'slow_down',
      'expired_token',
      'access_denied',
      'invalid_grant',
      'licence_suspended',
      'licence_ended',
      'eula_required',
      'eula_outdated',
    ],
    example: {
      body: {
        device_code: EXAMPLE.deviceCode,
        install_id: EXAMPLE.install,
        eula_version: EXAMPLE.eula,
      },
      response: {
        token_type: 'Bearer',
        licence_token: EXAMPLE.licence,
        expires_in: LICENCE_TOKEN_DAYS * 86_400,
        refresh_token: EXAMPLE.refresh,
      },
    },
  }),

  refreshLicence: operation({
    method: 'POST',
    path: '/v1/game/token/refresh',
    tag: 'Activation',
    summary: 'Get the next licence token',
    description: [
      `Do this in the background whenever the game is online and its licence token is more than ` +
        `${LICENCE_REFRESH_AFTER_HOURS} hours old. Never make the player wait for it.`,
      '',
      '- Each refresh gives a new refresh token. Store it, then forget the old one. The old one ' +
        'still works until the new one is used, so a lost answer costs nothing.',
      '- An old refresh token used after that means someone has a copy. The server then ends ' +
        'every token of this device and answers `refresh_token_reused`, and the game has to be ' +
        'activated again, under a new install ID.',
      '- So read the refresh token from where it is stored right before you send it: another ' +
        'window of the game on the same device may have replaced it.',
      `- A refresh token that nobody uses for ${REFRESH_TOKEN_DAYS} days expires.`,
      '- **When it is over.** `licence_ended` means that the copy was refunded or withdrawn. ' +
        '`invalid_grant` means that the device was removed, if the licence token gets ' +
        '`licence_revoked`. Never stop anybody in the middle of play for it: let the session that ' +
        'is running finish, and say in a menu that the game will ask for an activation. Then ' +
        'forget the licence token, so that the next start does.',
      '- Any other failure leaves the licence token the game already holds as it is: the player ' +
        'can play until it expires. So it is while a payment is disputed (`licence_suspended`), ' +
        'after an account was deleted (`licence_invalid`, then `invalid_grant`), for a code you do ' +
        'not know, and whenever nobody answers.',
      '- A newer EULA never stops a refresh. A player who does not accept it goes on under the ' +
        'one they accepted.',
    ].join('\n'),
    auth: 'none',
    body: TokenRefreshRequest,
    response: TokenResponse,
    errors: ['invalid_grant', 'refresh_token_reused', 'licence_suspended', 'licence_ended'],
    example: {
      body: { refresh_token: EXAMPLE.refresh, install_id: EXAMPLE.install },
      response: {
        token_type: 'Bearer',
        licence_token: EXAMPLE.licence,
        expires_in: LICENCE_TOKEN_DAYS * 86_400,
        refresh_token: EXAMPLE.refresh,
      },
    },
  }),

  getManifest: operation({
    method: 'GET',
    path: '/v1/game/{game}/manifest',
    tag: 'Updates',
    summary: 'Read the latest release',
    description: [
      'The signed manifest of the latest release for a platform and channel. Check it as ' +
        '`SignedManifest` says, then compare its `version` with the one that is running. Whatever ' +
        'goes wrong, keep the version that is running.',
      '',
      'Every licence gets `stable`. A `playtest` licence gets `playtest` too, and a proven seller ' +
        'who asked for early builds gets `early`. Any other channel is `wrong_licence_kind`.',
      '',
      'A build of another channel than `stable` may be played for longer than its channel can be ' +
        'followed: a playtest ends, and somebody switches early builds off. Such a build goes on ' +
        'with `stable`, for the manifest and for the download, or no update would ever reach it. ' +
        'So ask for `playtest` only under a `playtest` licence, and after `wrong_licence_kind` ask ' +
        'for `stable`. Then offer only a version that is newer than the one that is running.',
    ].join('\n'),
    auth: 'licence',
    params: Type.Object({ game: GameId }),
    query: Type.Object({
      platform: Platform,
      channel: Channel,
      version: described(Version, 'The version that is running.'),
    }),
    response: SignedManifest,
    errors: ['wrong_game', 'wrong_licence_kind', 'release_not_found'],
    example: {
      params: { game: 'horror' },
      query: { platform: 'windows', channel: 'stable', version: '1.2.0' },
      response: { payload_b64: 'eyJ9', sig_b64: 'AAAA', key_id: 'release-example' },
    },
  }),

  createDownload: operation({
    method: 'POST',
    path: '/v1/game/{game}/downloads',
    tag: 'Updates',
    summary: 'Get a download URL',
    description: [
      'Checks the licence, then gives a short-lived address for one build. Open it in the ' +
        "player's browser. If it has expired, ask again or open the library page. The website " +
        'gives a signed-in buyer the same file from their library.',
      '',
      '- Only the version in the current manifest can be downloaded. For any other the answer is ' +
        '`release_not_found`.',
      '- To ask again, use a new `Idempotency-Key`. With the same one, the first address comes ' +
        'back, and it may have expired.',
      '- A licence can start only so many downloads in a few hours, those from the website ' +
        'included. After that the answer is `rate_limited`.',
    ].join('\n'),
    auth: 'licence',
    params: Type.Object({ game: GameId }),
    body: DownloadRequest,
    response: DownloadResponse,
    errors: ['wrong_game', 'wrong_licence_kind', 'release_not_found'],
    example: {
      params: { game: 'horror' },
      body: { platform: 'windows', channel: 'stable', version: '1.3.0' },
      response: {
        url: 'https://downloads.streamerpay.example/horror/windows/1.3.0/setup.exe',
        expires_at: '2027-03-01T18:45:00Z',
        file_name: 'setup.exe',
        size: 5_368_709_120,
        sha256: EXAMPLE.hash,
      },
    },
  }),

  startSession: operation({
    method: 'POST',
    path: '/v1/game/sessions',
    tag: 'Playtime',
    summary: 'Start a play session',
    description:
      'Call it when play starts. If it fails, let the player play: record the session on the ' +
      'device, and send it later to `POST /v1/game/sessions/batch`.',
    auth: 'licence',
    body: SessionStartRequest,
    response: PlaySession,
    errors: ['session_conflict'],
    example: {
      body: {
        session_id: EXAMPLE.session,
        version: '1.3.0',
        platform: 'windows',
        started_at: '2027-03-01T18:30:00Z',
      },
      response: {
        session_id: EXAMPLE.session,
        started_at: '2027-03-01T18:30:00Z',
        last_seq: 0,
        ended_at: null,
      },
    },
  }),

  sendHeartbeat: operation({
    method: 'POST',
    path: '/v1/game/sessions/{id}/heartbeat',
    tag: 'Playtime',
    summary: 'Count a minute of play',
    description:
      `Send one every ${HEARTBEAT_SECONDS} seconds while the game runs. The minute counted is the ` +
      'one in which the server receives it. A heartbeat that could not be sent, or whose answer ' +
      "never came, is not repeated: add its minute to an offline session, by the server's clock as " +
      '`PlayedInterval` says. The server may have counted it, and only at the same time does it ' +
      'count once. No `Idempotency-Key` is needed here, because `seq` already makes a repeat ' +
      'harmless.',
    auth: 'licence',
    params: Type.Object({ id: described(Uuid, 'The session ID.') }),
    body: HeartbeatRequest,
    response: PlaySession,
    errors: ['session_not_found', 'session_conflict'],
    example: {
      params: { id: EXAMPLE.session },
      body: { seq: 12, client_time: '2027-03-01T18:42:00Z' },
      response: {
        session_id: EXAMPLE.session,
        started_at: '2027-03-01T18:30:00Z',
        last_seq: 12,
        ended_at: null,
      },
    },
  }),

  endSession: operation({
    method: 'POST',
    path: '/v1/game/sessions/{id}/end',
    tag: 'Playtime',
    summary: 'End a play session',
    description:
      'Call it when the player quits. Ending a session that has already ended changes nothing and ' +
      'answers the same.',
    auth: 'licence',
    params: Type.Object({ id: described(Uuid, 'The session ID.') }),
    body: SessionEndRequest,
    response: PlaySession,
    errors: ['session_not_found'],
    example: {
      params: { id: EXAMPLE.session },
      body: { client_time: '2027-03-01T19:12:20Z' },
      response: {
        session_id: EXAMPLE.session,
        started_at: '2027-03-01T18:30:00Z',
        last_seq: 42,
        ended_at: '2027-03-01T19:12:20Z',
      },
    },
  }),

  uploadOfflineSessions: operation({
    method: 'POST',
    path: '/v1/game/sessions/batch',
    tag: 'Playtime',
    summary: 'Send play recorded offline',
    description:
      `Keep offline play for up to ${OFFLINE_QUEUE_DAYS} days, and send it once the game is ` +
      'online. Time counts only while a licence token of this install was valid, never more than ' +
      'really passed, and each minute once for a licence, whatever is sent again.',
    auth: 'licence',
    body: SessionBatchRequest,
    response: SessionBatchResponse,
    errors: [],
    example: {
      body: {
        sessions: [
          {
            session_id: EXAMPLE.session,
            version: '1.3.0',
            platform: 'windows',
            started_at: '2027-03-01T18:30:00Z',
            ended_at: '2027-03-01T19:12:20Z',
            played: [{ from: '2027-03-01T18:30:00Z', to: '2027-03-01T19:12:20Z' }],
          },
        ],
      },
      response: {
        results: [{ session_id: EXAMPLE.session, status: 'accepted', minutes_added: 42 }],
      },
    },
  }),

  sendEvents: operation({
    method: 'POST',
    path: '/v1/game/events',
    tag: 'Playtime',
    summary: 'Record chapters and checkpoints',
    description:
      'Only a creator copy sends these. In any other copy the SDK drops them on the device. Queue ' +
      `events for up to ${OFFLINE_QUEUE_DAYS} days, and send them together. Each event counts ` +
      `once, by its \`event_id\`. A licence can add ${CHAPTER_EVENTS_PER_LICENCE.limit} in a day: ` +
      'after that the answer is `rate_limited`, and they wait on the device.',
    auth: 'creator_licence',
    body: EventBatchRequest,
    response: EventBatchResponse,
    errors: [],
    example: {
      body: {
        events: [
          {
            event_id: EXAMPLE.event,
            type: 'chapter',
            chapter_id: 'ch3',
            occurred_at: '2027-03-01T18:51:07Z',
          },
        ],
      },
      response: { results: [{ event_id: EXAMPLE.event, status: 'accepted' }] },
    },
  }),

  reportCrash: operation({
    method: 'POST',
    path: '/v1/game/crashes',
    tag: 'Crashes',
    summary: 'Report a crash',
    description:
      'At the first launch after a crash, ask the player, and call it only after a yes. A crash is ' +
      'a run that did not end with the player quitting, whether anybody played in it or not: save ' +
      'a mark when the game starts, and take it away when it quits. If the answer has an ' +
      '`upload`, send the log there with `PUT`, then forget the crash. Before the game is ' +
      'activated, or when its licence token does not hold, leave the token out: the install ID is ' +
      'enough, and a stricter limit applies. After a `licence_*` error that no new token cures, ' +
      `send it again like that. A log waits for up to ${OFFLINE_QUEUE_DAYS} days, for the player's ` +
      'answer or for a connection. Then delete it.',
    auth: 'licence_optional',
    body: CrashReportRequest,
    response: CrashReportResponse,
    errors: ['wrong_game', 'game_not_found'],
    example: {
      body: {
        crash_id: EXAMPLE.crash,
        game: 'horror',
        install_id: EXAMPLE.install,
        version: '1.3.0',
        platform: 'windows',
        occurred_at: '2027-03-01T19:12:20Z',
        signature_hash: EXAMPLE.hash,
        log: { content_length: 48_213, content_type: 'text/plain' },
      },
      response: {
        crash_id: EXAMPLE.crash,
        upload: {
          method: 'PUT',
          url: 'https://crash-logs.streamerpay.example/horror/crash.log',
          headers: {
            'Content-Length': '48213',
            'Content-Type': 'text/plain',
            'x-amz-acl': 'private',
          },
          expires_at: '2027-03-01T19:27:20Z',
        },
      },
    },
  }),

  getCreatorBadge: operation({
    method: 'GET',
    path: '/v1/game/creator-badge',
    tag: 'Badge',
    summary: 'Read the badge settings',
    description:
      'How to show the badge under a creator licence. Read it at launch, and again whenever the ' +
      'licence token is refreshed. Offline, use the last answer.',
    auth: 'creator_licence',
    response: BadgeSettings,
    errors: [],
    example: {
      response: {
        enabled: true,
        text: 'Code MAYA - streamerpay.example',
        label: 'Code',
        code: 'MAYA',
        site: 'streamerpay.example',
        tag: 'AFFILIATE',
        position: null,
        size: 'M',
        opacity: BADGE_OPACITY.default,
        sale_flash: false,
      },
    },
  }),

  getCreatorBadgeEvents: operation({
    method: 'GET',
    path: '/v1/game/creator-badge/events',
    tag: 'Badge',
    summary: 'Ask for new sales to flash',
    description:
      `Ask every \`interval\` seconds (now ${BADGE_POLL_SECONDS}) while the badge is on screen and ` +
      '`sale_flash` is on. Leave out `since` the first time: the answer has no events, only the ' +
      'cursor to start from, so a restart never flashes old sales.',
    auth: 'creator_licence',
    query: Type.Object({ since: Type.Optional(BadgeCursor) }),
    response: BadgeEventsResponse,
    errors: [],
    example: {
      query: { since: 'c1041' },
      response: {
        cursor: 'c1042',
        interval: BADGE_POLL_SECONDS,
        events: [{ id: 'c1042', game: 'cozy', occurred_at: '2027-03-01T18:55:31Z', test: false }],
      },
    },
  }),
} as const satisfies Record<string, GameOperation>;

export type GameOperationId = keyof typeof GAME_OPERATIONS;

export const GAME_OPERATION_IDS = Object.keys(GAME_OPERATIONS) as GameOperationId[];

/** What any operation can answer with. */
export const COMMON_ERRORS = [
  'invalid_request',
  'rate_limited',
  'internal_error',
] as const satisfies readonly GameErrorCode[];

/** What any POST can answer with: its body and its `Idempotency-Key`. */
export const POST_ERRORS = [
  'idempotency_in_progress',
  'payload_too_large',
  'unsupported_media_type',
  'idempotency_key_reused',
] as const satisfies readonly GameErrorCode[];

/** What an operation that reads a licence token can answer with. */
export const LICENCE_ERRORS = [
  'licence_invalid',
  'licence_expired',
  'licence_revoked',
  'licence_suspended',
  'licence_ended',
] as const satisfies readonly GameErrorCode[];

/** Every error an operation can answer with: its own, and those it shares. */
export function operationErrors(definition: GameOperation): GameErrorCode[] {
  const codes = new Set<GameErrorCode>([...COMMON_ERRORS, ...definition.errors]);
  if (definition.method === 'POST') for (const code of POST_ERRORS) codes.add(code);
  if (definition.auth !== 'none') for (const code of LICENCE_ERRORS) codes.add(code);
  if (definition.auth === 'licence' || definition.auth === 'creator_licence') {
    codes.add('licence_required');
  }
  if (definition.auth === 'creator_licence') codes.add('wrong_licence_kind');
  return [...codes];
}

type Part<Operation, Name extends string> =
  Operation extends Record<Name, infer Schema extends TSchema> ? Static<Schema> : undefined;

/** The parts of an operation's request, typed from its schemas. */
export interface OperationRequest<Id extends GameOperationId> {
  params: Part<(typeof GAME_OPERATIONS)[Id], 'params'>;
  query: Part<(typeof GAME_OPERATIONS)[Id], 'query'>;
  body: Part<(typeof GAME_OPERATIONS)[Id], 'body'>;
}

export type OperationResponse<Id extends GameOperationId> = Static<
  (typeof GAME_OPERATIONS)[Id]['response']
>;
