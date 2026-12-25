import { setTimeout as sleep } from 'node:timers/promises';

import { overlayAddressToken } from '@sp/db';

import { openOverlay, type OverlayMeasure } from './overlay';
import { ADDRESS_HEADER, startStack, type Stack } from './stack';
import { measured, missed, OVERLAY_TARGETS } from './targets';

export interface OverlayRun {
  /** Each of a streamer of its own, so that no answer serves two of them. */
  overlays: number;
  /** All of them open within so many seconds, one after the other; 0 for the same instant. */
  within: number;
  minutes: number;
  /** Sales a minute, of all the streamers together. */
  sales: number;
  /** How long a sale may still be on its way to the stream once there are no more, in seconds. */
  patience?: number;
  say: (line: string) => void;
}

/** How often somebody buys, and somebody's chat asks. */
const TICK_MS = 250;

/** Runs the load on an api of its own. Resolves to what went wrong or was too slow. */
export async function runOverlayLoad(wanted: OverlayRun): Promise<string[]> {
  const stack = await startStack(['api']);
  try {
    return await loadOverlays(stack, wanted);
  } finally {
    await stack.stop();
  }
}

/** What a streamer's overlay should have shown by now, and what it did show. */
interface Stream {
  /** When each sale was made that has not been on the stream yet, the oldest first. */
  due: number[];
  sales: number;
  /** The number on its counter. */
  counted: number | null;
}

const isRight = ({ due, sales, counted }: Stream): boolean => due.length === 0 && counted === sales;

/** The load itself, on an api that runs. */
export async function loadOverlays(
  stack: Pick<Stack, 'api' | 'sql' | 'sealing' | 'errors'>,
  { overlays, within, minutes, sales, patience = 30, say }: OverlayRun,
): Promise<string[]> {
  const problems = new Map<string, number>();
  const failed = (problem: string) => problems.set(problem, (problems.get(problem) ?? 0) + 1);
  const times = new Map<OverlayMeasure, number[]>();
  const took = (what: OverlayMeasure, milliseconds: number) => {
    const all = times.get(what) ?? [];
    times.set(what, all);
    all.push(milliseconds);
  };

  await stack.sql`UPDATE games SET status = 'on_sale'`;
  const streamers = await makeStreamers(stack, overlays);
  const streams = new Map<string, Stream>();
  const each = (is: (stream: Stream) => boolean) => () => [...streams.values()].every(is);
  say(`${overlays} overlays open within ${within} s, and stay for ${minutes} minutes`);
  const began = performance.now();
  const open: (() => void)[] = [];
  /** Opens the overlay of one streamer, and compares what it shows with what was sold. */
  const show = ({ creatorId, code, token }: Streamer, nth: number) => {
    const stream: Stream = { due: [], sales: 0, counted: null };
    streams.set(creatorId, stream);
    return openOverlay({
      ...{ api: stack.api, token, took, failed },
      address: `10.${(nth >> 16) & 255}.${(nth >> 8) & 255}.${nth & 255}`,
      tell: ({ code: shown, alerts, counter }) => {
        const now = performance.now();
        if (shown !== code) failed(`an overlay shows the code ${shown}, and not its own`);
        for (let left = alerts.reduce((sum, { count }) => sum + count, 0); left > 0; left -= 1) {
          const since = stream.due.shift();
          if (since === undefined) failed('an alert came for no sale, or for the second time');
          else took('until it is on the stream', now - since);
        }
        stream.counted = counter?.value ?? null;
      },
    });
  };

  try {
    for (const [nth, streamer] of streamers.entries()) {
      const early = began + (nth / overlays) * within * 1000 - performance.now();
      if (early > 1) await sleep(early);
      open.push(show(streamer, nth));
    }
    await eventually(
      each(({ counted }) => counted !== null),
      patience,
    );
    say(`all of them show something after ${Math.round(performance.now() - began)} ms`);
    let owed = 0;
    while (performance.now() - began < minutes * 60_000) {
      const ticked = performance.now();
      owed += (sales / 60_000) * TICK_MS;
      const buying = Math.min(Math.floor(owed), streamers.length);
      owed -= buying;
      await Promise.all([
        sell(stack, streams, someOf(streamers, buying)),
        ask(stack, someOf(streamers, 1), took, failed),
      ]);
      await sleep(Math.max(0, TICK_MS - (performance.now() - ticked)));
    }
    await eventually(each(isRight), patience);
  } finally {
    for (const close of open) close();
  }

  const found = [...problems].map(([problem, often]) =>
    often > 1 ? `${problem} (${often} times)` : problem,
  );
  const all = [...streams.values()].reduce((sum, stream) => sum + stream.sales, 0);
  const wrong = [...streams.values()].filter((stream) => !isRight(stream));
  const missing = wrong.reduce((sum, { due }) => sum + due.length, 0);
  if (missing > 0) found.push(`${missing} of ${all} sales were never on the stream`);
  else if (wrong.length > 0) found.push(`${wrong.length} counters do not have every sale`);
  found.push(...stack.errors.map((line) => `in the log: ${line}`));

  const asked = times.get('what is new')?.length ?? 0;
  const seconds = (performance.now() - began) / 1000;
  const row = (name: string, cells: string[]) =>
    say(`${name.padEnd(28)}${cells.map((cell) => cell.padStart(20)).join('')}`);
  say('');
  say(`${asked} answers to what is new, ${Math.round(asked / seconds)} a second, and ${all} sales`);
  row('', ['half', '95 of 100', '99 of 100', 'the slowest']);
  for (const [name, target] of Object.entries(OVERLAY_TARGETS)) {
    const got = measured(times.get(name as OverlayMeasure) ?? []);
    const misses = missed(name, got, target);
    found.push(...misses);
    row(name, [
      ...[`${got.p50} ms`, `${got.p95} ms (${target.p95})`, `${got.p99} ms (${target.p99})`],
      ...[`${got.max} ms`, ...(misses.length > 0 ? ['TOO SLOW'] : [])],
    ]);
  }
  return found;
}

/** Waits until something is so, or for so many seconds. */
async function eventually(isSo: () => boolean, seconds: number): Promise<void> {
  const end = performance.now() + seconds * 1000;
  while (!isSo() && performance.now() < end) await sleep(100);
}

/** So many of them by chance, none of them twice. */
function someOf<T>(all: readonly T[], many: number): T[] {
  const chosen = new Set<T>();
  while (chosen.size < Math.min(many, all.length)) {
    const one = all[Math.floor(Math.random() * all.length)];
    if (one !== undefined) chosen.add(one);
  }
  return [...chosen];
}

interface Streamer {
  creatorId: string;
  code: string;
  token: string;
}

/** Streamers with a code that works, and the token in each one's address, as their dashboard makes it. */
async function makeStreamers(
  { sql, sealing }: Pick<Stack, 'sql' | 'sealing'>,
  many: number,
): Promise<Streamer[]> {
  const made = await sql<{ creatorId: string; code: string }[]>`
    WITH people AS (
      INSERT INTO users (email, email_normalized)
      SELECT 'streamer_' || nth || '@stream.test', 'streamer_' || nth || '@stream.test'
      FROM generate_series(1, ${many}::int) nth
      RETURNING id, split_part(email, '@', 1) AS name
    ), agreed AS (
      INSERT INTO terms_acceptances (user_id, document, version) SELECT id, 'creator', '1.0' FROM people
    ), streamers AS (
      INSERT INTO creators (user_id, handle) SELECT id, name FROM people RETURNING id, handle
    )
    INSERT INTO creator_codes (creator_id, code, is_primary)
    SELECT id, upper(handle), true FROM streamers
    RETURNING creator_id AS "creatorId", code
  `;
  return Promise.all(
    made.map(async ({ creatorId, code }) => {
      const token = await overlayAddressToken(sql, { creatorId, sealing, now: new Date() });
      if (token === null) throw new Error('a new address has no token');
      return { creatorId, code, token };
    }),
  );
}

/** Somebody buys with the code of each of these. The event is what a settled sale leaves. */
async function sell(
  { sql }: Pick<Stack, 'sql'>,
  streams: ReadonlyMap<string, Stream>,
  streamers: readonly Streamer[],
): Promise<void> {
  if (streamers.length === 0) return;
  const ids = streamers.map(({ creatorId }) => creatorId);
  for (const id of ids) {
    const stream = streams.get(id);
    if (!stream) continue;
    stream.due.push(performance.now());
    stream.sales += 1;
  }
  await sql`
    INSERT INTO sale_events (creator_id, game_id, kind, is_test)
    SELECT id, (SELECT id FROM games WHERE slug = 'horror'), 'sale', false
    FROM unnest(${ids}::uuid[]) id
  `;
}

/** Somebody types `!code` in a streamer's chat, and the bot asks us. */
async function ask(
  { api }: Pick<Stack, 'api'>,
  [streamer]: readonly Streamer[],
  took: (what: OverlayMeasure, milliseconds: number) => void,
  failed: (problem: string) => void,
): Promise<void> {
  if (!streamer) return;
  const began = performance.now();
  try {
    const answer = await fetch(`${api}/chat/${streamer.code}/code`, {
      headers: { [ADDRESS_HEADER]: '10.255.0.1' },
      signal: AbortSignal.timeout(5_000),
    });
    const text = await answer.text();
    took('a chat command meanwhile', performance.now() - began);
    if (!answer.ok || !text.includes(streamer.code)) {
      failed(`a chat command answered ${answer.status}: ${text.slice(0, 100)}`);
    }
  } catch (error) {
    failed(`a chat command: ${error instanceof Error ? error.message : String(error)}`);
  }
}
