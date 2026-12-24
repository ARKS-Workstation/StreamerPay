import type { RecordedAnswer } from './twitch-helix';

/**
 * Answers of IGDB's `POST /v4/games`, and of Helix's Get Games for the same games, field for field
 * as they document them, for tests only. The games in them are made up.
 */
const JSON_TYPE = { 'content-type': 'application/json;charset=utf-8' };
const HELIX = { ...JSON_TYPE, 'ratelimit-limit': '800', 'ratelimit-remaining': '700' };

export const IGDB = {
  /** `search "night shift"`: out, announced without a date, and nearly nothing known. */
  search: {
    status: 200,
    headers: JSON_TYPE,
    body: [
      {
        id: 301_204,
        name: 'Night Shift: Dubai',
        first_release_date: 1_801_440_000,
        involved_companies: [
          { id: 910_001, company: { id: 71_001, name: 'Sample Publishing' }, developer: false },
          { id: 910_002, company: { id: 71_002, name: 'Sample Studio' }, developer: true },
        ],
      },
      {
        id: 88_120,
        name: 'Night Shift',
        involved_companies: [
          { id: 910_003, company: { id: 71_003, name: 'One Dev' }, developer: true },
        ],
      },
      { id: 4077, name: 'The Night Shift' },
    ],
  },
  /** `where id = 301204`. */
  one: {
    status: 200,
    headers: JSON_TYPE,
    body: [{ id: 301_204, name: 'Night Shift: Dubai', first_release_date: 1_801_440_000 }],
  },
  none: { status: 200, headers: JSON_TYPE, body: [] },
  /** A query IGDB cannot read: a list with one error in it. */
  syntaxError: {
    status: 400,
    headers: JSON_TYPE,
    body: [{ title: 'Syntax Error', status: 400, cause: 'Expecting a STRING as input' }],
  },
  unauthorized: {
    status: 401,
    headers: JSON_TYPE,
    body: { message: 'Authorization Failure. Have you tried:', 'Tip 1': 'a valid token' },
  },
  tooMany: { status: 429, headers: JSON_TYPE, body: { message: 'Too Many Requests' } },
  /** Helix's Get Games: a game with its IGDB ID, and one that has none (empty or null). */
  categories: {
    status: 200,
    headers: HELIX,
    body: {
      data: [
        {
          id: '1690801234',
          name: 'Night Shift: Dubai',
          box_art_url: 'https://static-cdn.jtvnw.net/ttv-boxart/1690801234-{width}x{height}.jpg',
          igdb_id: '301204',
        },
        {
          id: '509900',
          name: 'night shift',
          box_art_url: 'https://static-cdn.jtvnw.net/ttv-boxart/509900-{width}x{height}.jpg',
          igdb_id: '',
        },
        { id: '509901', name: 'Odd one', box_art_url: '', igdb_id: null },
      ],
    },
  },
  noCategories: { status: 200, headers: HELIX, body: { data: [] } },
} satisfies Record<string, RecordedAnswer>;
