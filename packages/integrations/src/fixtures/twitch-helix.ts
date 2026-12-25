/**
 * Answers of Twitch's Helix API, field for field as its reference documents them (rate-limit
 * headers included), for tests only. They hold no real account: IDs, names and titles are made up.
 */

export interface RecordedAnswer {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

const JSON_TYPE = { 'content-type': 'application/json; charset=utf-8' };

/** The bucket as Helix reports it on every answer: 800 calls a minute, reset in Unix seconds. */
const bucket = (remaining: number, reset = 1_797_000_060) => ({
  ...JSON_TYPE,
  'ratelimit-limit': '800',
  'ratelimit-remaining': String(remaining),
  'ratelimit-reset': String(reset),
});

const CALLBACK = 'https://streamerpay.example/webhooks/twitch';

const subscription = (
  id: string,
  type: string,
  version: string,
  condition: Record<string, string>,
  status = 'enabled',
  cost = 0,
) => ({
  id,
  status,
  type,
  version,
  condition,
  created_at: '2026-12-10T20:29:44.123456789Z',
  transport: { method: 'webhook', callback: CALLBACK },
  cost,
});

export const HELIX = {
  /** `POST id.twitch.tv/oauth2/token` with `grant_type=client_credentials`. */
  token: {
    status: 200,
    headers: JSON_TYPE,
    body: { access_token: 'app-token-1', expires_in: 5_011_271, token_type: 'bearer' },
  },
  tokenRefused: {
    status: 403,
    headers: JSON_TYPE,
    body: { status: 403, message: 'invalid client secret' },
  },
  /** `GET /helix/users?id=141981764`. */
  users: {
    status: 200,
    headers: bucket(799),
    body: {
      data: [
        {
          id: '141981764',
          login: 'mossyrook',
          display_name: 'MossyRook',
          type: '',
          broadcaster_type: 'affiliate',
          description: 'Slow games, loud teapot.',
          profile_image_url: 'https://static-cdn.jtvnw.net/jtv_user_pictures/fixture-300x300.png',
          offline_image_url: '',
          view_count: 0,
          created_at: '2016-12-14T20:32:28Z',
        },
      ],
    },
  },
  /** `GET /helix/videos?user_id=141981764&first=1`: the newest, a broadcast that was kept. */
  videos: {
    status: 200,
    headers: bucket(798),
    body: {
      data: [
        {
          id: '2335411218',
          stream_id: '40952121000',
          user_id: '141981764',
          user_login: 'mossyrook',
          user_name: 'MossyRook',
          title: 'Slow Sunday',
          description: '',
          created_at: '2026-12-20T18:00:02Z',
          published_at: '2026-12-20T18:00:02Z',
          url: 'https://www.twitch.tv/videos/2335411218',
          thumbnail_url: '',
          viewable: 'public',
          view_count: 41,
          language: 'en',
          type: 'archive',
          duration: '3h8m33s',
          muted_segments: null,
        },
      ],
      pagination: { cursor: 'eyJiIjpudWxsLCJhIjp7Ik9mZnNldCI6MX19' },
    },
  },
  /** The same for a channel that has no videos, or whose broadcasts Twitch does not keep. */
  videosNone: { status: 200, headers: bucket(797), body: { data: [], pagination: {} } },
  /**
   * `GET /helix/channels/followers?broadcaster_id=141981764&first=1` with an application's token:
   * how many there are, and nobody by name.
   */
  followers: { status: 200, headers: bucket(796), body: { total: 1240, data: [], pagination: {} } },
  /** `GET /helix/streams?user_id=141981764&user_id=98765&first=100`: one of the two is live. */
  streamsByUser: {
    status: 200,
    headers: bucket(798),
    body: {
      data: [
        {
          id: '40952121085',
          user_id: '141981764',
          user_login: 'mossyrook',
          user_name: 'MossyRook',
          game_id: '900001',
          game_name: 'Horror game',
          type: 'live',
          title: 'Night one, lights off',
          viewer_count: 312,
          started_at: '2026-12-24T18:04:21Z',
          language: 'en',
          thumbnail_url:
            'https://static-cdn.jtvnw.net/previews-ttv/live_user_mossyrook-{width}x{height}.jpg',
          tag_ids: [],
          tags: ['English'],
          is_mature: false,
        },
      ],
      pagination: {},
    },
  },
  /** The same call before Twitch's own list has caught up with `stream.online`. */
  streamsEmpty: { status: 200, headers: bucket(797), body: { data: [], pagination: {} } },
  /** `GET /helix/streams?game_id=900001&first=100`, page one: a short page with a cursor. */
  streamsByGamePage1: {
    status: 200,
    headers: bucket(796),
    body: {
      data: [
        {
          id: '40952121085',
          user_id: '141981764',
          user_login: 'mossyrook',
          user_name: 'MossyRook',
          game_id: '900001',
          game_name: 'Horror game',
          type: 'live',
          title: 'Night one, lights off',
          viewer_count: 312,
          started_at: '2026-12-24T18:04:21Z',
          language: 'en',
          thumbnail_url: 'https://static-cdn.jtvnw.net/previews-ttv/a-{width}x{height}.jpg',
          tag_ids: [],
          tags: [],
          is_mature: false,
        },
        {
          id: '40952121086',
          user_id: '555000111',
          user_login: 'someone_else',
          user_name: 'Someone_Else',
          game_id: '900001',
          game_name: 'Horror game',
          type: 'live',
          title: 'Blind run',
          viewer_count: 40,
          started_at: '2026-12-24T17:10:00Z',
          language: 'de',
          thumbnail_url: 'https://static-cdn.jtvnw.net/previews-ttv/b-{width}x{height}.jpg',
          tag_ids: [],
          tags: [],
          is_mature: false,
        },
      ],
      pagination: { cursor: 'eyJiIjp7IkN1cnNvciI6IjIifX0' },
    },
  },
  /** Page two: a stream that slipped down from page one, a new one, and no cursor. */
  streamsByGamePage2: {
    status: 200,
    headers: bucket(795),
    body: {
      data: [
        {
          id: '40952121086',
          user_id: '555000111',
          user_login: 'someone_else',
          user_name: 'Someone_Else',
          game_id: '900001',
          game_name: 'Horror game',
          type: 'live',
          title: 'Blind run',
          viewer_count: 12,
          started_at: '2026-12-24T17:10:00Z',
          language: 'de',
          thumbnail_url: 'https://static-cdn.jtvnw.net/previews-ttv/b-{width}x{height}.jpg',
          tag_ids: [],
          tags: [],
          is_mature: false,
        },
        {
          id: '40952121087',
          user_id: '555000222',
          user_login: 'third_channel',
          user_name: 'Third_Channel',
          game_id: '',
          game_name: '',
          type: 'live',
          title: '',
          viewer_count: 0,
          started_at: '2026-12-24T18:30:00Z',
          language: 'other',
          thumbnail_url: 'https://static-cdn.jtvnw.net/previews-ttv/c-{width}x{height}.jpg',
          tag_ids: [],
          tags: [],
          is_mature: true,
        },
      ],
      pagination: {},
    },
  },
  /** `POST /helix/eventsub/subscriptions`: accepted, and not enabled before our challenge answer. */
  subscriptionCreated: {
    status: 202,
    headers: bucket(794),
    body: {
      data: [
        subscription(
          '26b1c993-bfcf-44d9-b876-379dacafe75a',
          'stream.online',
          '1',
          { broadcaster_user_id: '141981764' },
          'webhook_callback_verification_pending',
        ),
      ],
      total: 7,
      total_cost: 1,
      max_total_cost: 10_000,
    },
  },
  subscriptionExists: {
    status: 409,
    headers: bucket(793),
    body: {
      error: 'Conflict',
      status: 409,
      message: 'subscription already exists',
      id: '26b1c993-bfcf-44d9-b876-379dacafe75a',
    },
  },
  /** Over the application's `max_total_cost`: a 429 that is not about the bucket. */
  subscriptionLimit: {
    status: 429,
    headers: bucket(792),
    body: { error: 'Too Many Requests', status: 429, message: 'cost exceeded' },
  },
  subscriptionBadRequest: {
    status: 400,
    headers: bucket(791),
    body: { error: 'Bad Request', status: 400, message: 'invalid transport and auth combination' },
  },
  /** `GET /helix/eventsub/subscriptions`, in two pages. */
  subscriptionsPage1: {
    status: 200,
    headers: bucket(790),
    body: {
      total: 3,
      data: [
        subscription('26b1c993-bfcf-44d9-b876-379dacafe75a', 'stream.online', '1', {
          broadcaster_user_id: '141981764',
        }),
        subscription(
          '35016908-41ff-33ce-7879-61b8dfc2ee16',
          'channel.update',
          '2',
          { broadcaster_user_id: '141981764' },
          'notification_failures_exceeded',
        ),
      ],
      total_cost: 1,
      max_total_cost: 10_000,
      pagination: { cursor: 'eyJiIjpudWxsLCJhIjp7IkN1cnNvciI6IjIifX0' },
    },
  },
  subscriptionsPage2: {
    status: 200,
    headers: bucket(789),
    body: {
      total: 3,
      data: [
        subscription('9a8f1c0e-2c5b-4d1f-8f6a-0c7f3f5f2b11', 'user.authorization.revoke', '1', {
          client_id: 'clientid123456',
        }),
      ],
      total_cost: 1,
      max_total_cost: 10_000,
      pagination: {},
    },
  },
  /** `DELETE /helix/eventsub/subscriptions?id=...`. */
  subscriptionDeleted: { status: 204, headers: bucket(788), body: null },
  subscriptionNotFound: {
    status: 404,
    headers: bucket(787),
    body: { error: 'Not Found', status: 404, message: 'subscription not found' },
  },
  unauthorized: {
    status: 401,
    headers: JSON_TYPE,
    body: { error: 'Unauthorized', status: 401, message: 'Invalid OAuth token' },
  },
  /** The bucket is empty until the reset. */
  rateLimited: {
    status: 429,
    headers: bucket(0),
    body: { error: 'Too Many Requests', status: 429, message: 'Request limit exceeded' },
  },
  unavailable: {
    status: 503,
    headers: JSON_TYPE,
    body: { error: 'Service Unavailable', status: 503, message: '' },
  },
} satisfies Record<string, RecordedAnswer>;

/** A recorded answer as `fetch` gives it, with other headers when a test needs them. */
export function recorded(answer: RecordedAnswer, headers: Record<string, string> = {}): Response {
  return new Response(answer.body === null ? null : JSON.stringify(answer.body), {
    status: answer.status,
    headers: { ...answer.headers, ...headers },
  });
}
