import {
  CRASH_LOG_MAX_BYTES,
  CRASH_UPLOAD_MINUTES,
  HEARTBEAT_SECONDS,
  OFFLINE_QUEUE_DAYS,
} from '@sp/config';
import { Type, type Static } from 'typebox';

import {
  described,
  GameId,
  InstallId,
  nullable,
  Platform,
  Sha256,
  strings,
  Timestamp,
  Uuid,
  Version,
} from './schema';

/** Playtime, chapter events and crash reports (plan 8.2, 8.5, 8.6). */

const SessionId = described(
  Uuid,
  'A random UUID the game makes when the session starts. Sending the same session again adds nothing.',
);

export const SessionStartRequest = Type.Object(
  {
    session_id: SessionId,
    version: described(Version, 'The version of the game being played.'),
    platform: Platform,
    started_at: Timestamp,
  },
  { title: 'SessionStartRequest' },
);
export type SessionStartRequest = Static<typeof SessionStartRequest>;

export const PlaySession = Type.Object(
  {
    session_id: Uuid,
    started_at: Timestamp,
    last_seq: Type.Integer({
      minimum: 0,
      description: 'The highest heartbeat sequence number received; 0 before the first.',
    }),
    ended_at: nullable(described(Timestamp, 'When it ended.')),
  },
  { title: 'PlaySession', description: 'A session as the server has it.' },
);
export type PlaySession = Static<typeof PlaySession>;

export const HeartbeatRequest = Type.Object(
  {
    seq: Type.Integer({
      minimum: 1,
      maximum: 2_147_483_647,
      description:
        `1 for the first heartbeat, ${HEARTBEAT_SECONDS} seconds after the start, and one more ` +
        'each time. A number the server has already seen adds nothing.',
    }),
    client_time: described(Timestamp, "The device's clock when it was sent."),
  },
  { title: 'HeartbeatRequest' },
);
export type HeartbeatRequest = Static<typeof HeartbeatRequest>;

export const SessionEndRequest = Type.Object(
  { client_time: described(Timestamp, 'When the player stopped, as `PlayedInterval` has it.') },
  { title: 'SessionEndRequest' },
);
export type SessionEndRequest = Static<typeof SessionEndRequest>;

export const PlayedInterval = Type.Object(
  { from: Timestamp, to: Timestamp },
  {
    title: 'PlayedInterval',
    description:
      'Time the game was running without a break. Each full minute of it counts, as a heartbeat ' +
      'would. Measure its length with a clock that only runs forward: setting the time during play ' +
      "must not make it longer. When it was goes by the server's clock: the `Date` header of its " +
      "last answer, and what that forward clock has counted since. The device's own clock is only " +
      'for a run of the game that has not reached the server yet. Once it does, move what that ' +
      'run has written down by the difference before you send it.',
  },
);
export type PlayedInterval = Static<typeof PlayedInterval>;

export const OfflineSession = Type.Object(
  {
    session_id: described(
      Uuid,
      "The session's own ID. It may be a session that started online and then lost its connection.",
    ),
    version: described(Version, 'The version of the game that was played.'),
    platform: Platform,
    started_at: Timestamp,
    ended_at: nullable(
      described(
        Timestamp,
        'Null while the session is still running, or if it never ended cleanly.',
      ),
    ),
    played: Type.Array(PlayedInterval, {
      minItems: 1,
      maxItems: 500,
      description:
        'The time played offline. Leave out time the device slept, and join intervals that touch.',
    }),
  },
  { title: 'OfflineSession' },
);
export type OfflineSession = Static<typeof OfflineSession>;

export const SessionBatchRequest = Type.Object(
  { sessions: Type.Array(OfflineSession, { minItems: 1, maxItems: 100 }) },
  { title: 'SessionBatchRequest' },
);
export type SessionBatchRequest = Static<typeof SessionBatchRequest>;

/** Why an item of a batch, or part of it, was not taken. */
export const RejectReason = strings(
  ['outside_licence', 'in_future', 'too_long', 'id_conflict', 'invalid'],
  {
    title: 'RejectReason',
    description: [
      '`outside_licence`: before or after the time a licence token of this install covered.',
      '`in_future`: later than the server’s clock.',
      '`too_long`: outside the session’s own start and end.',
      '`id_conflict`: the ID already belongs to something else.',
      '`invalid`: the times contradict each other.',
      'New reasons may be added.',
    ].join(' '),
  },
);
export type RejectReason = Static<typeof RejectReason>;

export const SessionResult = Type.Object(
  {
    session_id: Uuid,
    status: strings(['accepted', 'partial', 'rejected'], {
      description:
        '`partial`: some of the time was not counted. Whatever the status, forget what you sent: ' +
        'sending it again changes nothing.',
    }),
    minutes_added: Type.Integer({
      minimum: 0,
      description: 'Minutes this licence gained. 0 for a session sent before.',
    }),
    reason: Type.Optional(RejectReason),
  },
  { title: 'SessionResult' },
);
export type SessionResult = Static<typeof SessionResult>;

export const SessionBatchResponse = Type.Object(
  {
    results: Type.Array(SessionResult, {
      description: 'One result for each session, in the order sent.',
    }),
  },
  { title: 'SessionBatchResponse' },
);
export type SessionBatchResponse = Static<typeof SessionBatchResponse>;

export const GameEvent = Type.Object(
  {
    event_id: described(
      Uuid,
      'A random UUID the game makes for this event. An event sent twice counts once.',
    ),
    type: strings(['chapter', 'checkpoint'], {
      description: '`chapter` when a chapter is reached; `checkpoint` for a point within one.',
    }),
    chapter_id: Type.String({
      pattern: '^[A-Za-z0-9_.-]{1,64}$',
      description: "The game's own name for the chapter or checkpoint, such as `ch3`.",
    }),
    occurred_at: described(
      Timestamp,
      "By the device's clock. A time that cannot be right, later than now or more than " +
        `${OFFLINE_QUEUE_DAYS} days ago, is taken as now.`,
    ),
  },
  { title: 'GameEvent' },
);
export type GameEvent = Static<typeof GameEvent>;

export const EventBatchRequest = Type.Object(
  { events: Type.Array(GameEvent, { minItems: 1, maxItems: 500 }) },
  { title: 'EventBatchRequest' },
);
export type EventBatchRequest = Static<typeof EventBatchRequest>;

export const EventResult = Type.Object(
  {
    event_id: Uuid,
    status: strings(['accepted', 'duplicate', 'rejected'], {
      description:
        '`duplicate`: sent before. `rejected`: see the reason. Whatever the status, forget the ' +
        'event: it needs no second try.',
    }),
    reason: Type.Optional(RejectReason),
  },
  { title: 'EventResult' },
);
export type EventResult = Static<typeof EventResult>;

export const EventBatchResponse = Type.Object(
  {
    results: Type.Array(EventResult, {
      description: 'One result for each event, in the order sent.',
    }),
  },
  { title: 'EventBatchResponse' },
);
export type EventBatchResponse = Static<typeof EventBatchResponse>;

export const CrashReportRequest = Type.Object(
  {
    crash_id: described(
      Uuid,
      'A random UUID the game makes for this crash. A crash reported twice counts once.',
    ),
    game: described(GameId, 'The game that crashed. With a licence token, the same game as its.'),
    install_id: described(
      InstallId,
      'The install that crashed. With a licence token, the token says it and this is not read.',
    ),
    version: described(Version, 'The version that crashed.'),
    platform: Platform,
    occurred_at: described(
      Timestamp,
      "By the device's clock. A time that cannot be right, later than now or more than " +
        `${OFFLINE_QUEUE_DAYS} days ago, is taken as now.`,
    ),
    signature_hash: described(
      Sha256,
      'Groups the same crash across players: the SHA-256 of the error line, or of the top of the ' +
        'stack, with numbers, addresses and file paths taken out first.',
    ),
    log: Type.Optional(
      Type.Object(
        {
          content_length: Type.Integer({
            minimum: 1,
            maximum: CRASH_LOG_MAX_BYTES,
            description:
              `The exact size of the upload in bytes, at most ${CRASH_LOG_MAX_BYTES}. For a longer ` +
              'log, send its end.',
          }),
          content_type: strings(['text/plain', 'application/gzip'], {
            description: 'Sent again, unchanged, with the upload.',
          }),
        },
        { description: 'Leave it out when there is no log to upload.' },
      ),
    ),
  },
  { title: 'CrashReportRequest' },
);
export type CrashReportRequest = Static<typeof CrashReportRequest>;

export const CrashUpload = Type.Object(
  {
    method: Type.Literal('PUT'),
    url: Type.String({ format: 'uri', description: 'Where to send the log, until `expires_at`.' }),
    headers: Type.Object(
      {},
      {
        additionalProperties: Type.String(),
        description:
          'Send exactly these headers: the URL is signed for them. Most HTTP libraries set ' +
          '`Content-Length` themselves, from the body.',
      },
    ),
    expires_at: described(
      Timestamp,
      `When the URL stops working, ${CRASH_UPLOAD_MINUTES} minutes after it was made. If the log ` +
        'could not be sent by then, report the crash again, with the same `crash_id` and a new ' +
        '`Idempotency-Key`: that gives another URL.',
    ),
  },
  { title: 'CrashUpload' },
);
export type CrashUpload = Static<typeof CrashUpload>;

export const CrashReportResponse = Type.Object(
  {
    crash_id: Uuid,
    upload: nullable(CrashUpload),
  },
  {
    title: 'CrashReportResponse',
    description:
      '`upload` is null when there is nothing to send: the report has no log, or the crash is so ' +
      'old that its log is no longer wanted. Then delete the log on the device.',
  },
);
export type CrashReportResponse = Static<typeof CrashReportResponse>;
