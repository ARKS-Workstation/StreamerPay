import { randomUUID } from 'node:crypto';

import { CrashReportResponse, type CrashReportRequest } from '@sp/api-contract';
import { CRASH_LOG_MAX_BYTES, ROUTE_LIMITS } from '@sp/config';
import { answerPresigned } from '@sp/testing';
import { Value } from 'typebox/value';
import { beforeEach, describe, expect, it } from 'vitest';

import { CRASH_LOGS_SECRET, errorCode, useGameApi, type TestDevice } from './test-helpers';

const game = useGameApi();
const NOW = new Date('2027-03-01T10:00:00Z');
const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
beforeEach(() => {
  game.clock.now = NOW;
});

/** What a game reports the next time it starts, before anybody has activated it. */
const crash = (change: Partial<CrashReportRequest> = {}): CrashReportRequest => ({
  crash_id: randomUUID(),
  game: 'horror',
  install_id: randomUUID(),
  version: '1.3.0',
  platform: 'windows',
  occurred_at: '2027-02-28T21:14:09Z',
  signature_hash: '5c'.repeat(32),
  log: { content_length: 48_213, content_type: 'text/plain' },
  ...change,
});

/** Each call from an address of its own, unless it names one. */
let address = 0;
const report = (
  body: object,
  {
    from = null,
    ip = `198.51.100.${(address += 1)}`,
    ...options
  }: { from?: TestDevice | null; ip?: string; key?: string; at?: 0 | 1 } = {},
) => game.post(from, '/crashes', body, { ip, ...options });
const uploadOf = (answer: Awaited<ReturnType<typeof report>>) =>
  answer.json<CrashReportResponse>().upload;

/** What the bucket says when the game sends its log. */
const send = (
  upload: CrashReportResponse['upload'],
  { headers = {}, now = NOW }: { headers?: Record<string, string>; now?: Date } = {},
) =>
  answerPresigned(
    { method: 'PUT', url: upload?.url ?? '', headers: { ...upload?.headers, ...headers } },
    { secretAccessKey: CRASH_LOGS_SECRET, now },
  );

const kept = async (id: string) => {
  const [row] = await game.db.sql<{ install_id: string; log_object_key: string | null }[]>`
    SELECT install_id, log_object_key FROM crash_reports WHERE id = ${id}
  `;
  return row;
};

describe('POST /v1/game/crashes (plan 8.2, 8.6)', () => {
  it('keeps the report of a game nobody has activated, and takes its log for 15 minutes', async () => {
    const one = crash();
    const answer = await report({ ...one, install_id: one.install_id.toUpperCase() });
    expect(answer.statusCode, answer.body).toBe(200);
    expect(Value.Check(CrashReportResponse, answer.json())).toBe(true);
    const upload = uploadOf(answer);
    const key = `horror/${one.crash_id}.log`;
    expect(answer.json()).toEqual({
      crash_id: one.crash_id,
      upload: {
        method: 'PUT',
        url: expect.stringContaining(`https://sp-crash-logs.ams3.digitaloceanspaces.com/${key}?`),
        headers: {
          'Content-Length': '48213',
          'Content-Type': 'text/plain',
          'x-amz-acl': 'private',
        },
        expires_at: '2027-03-01T10:15:00.000Z',
      },
    });
    expect(await kept(one.crash_id)).toEqual({ install_id: one.install_id, log_object_key: key });
    expect([send(upload), send(upload, { now: later(14.9) })]).toEqual([200, 200]);
    // Not later, and nothing but the size and the type that it told us.
    expect(send(upload, { now: later(15) })).toBe(403);
    expect(send(upload, { headers: { 'Content-Length': '48214' } })).toBe(403);
    expect(send(upload, { headers: { 'Content-Type': 'text/html' } })).toBe(403);
  });

  it('takes no log above the cap, and no report without what we need', async () => {
    const sized = (content_length: number) =>
      crash({ log: { content_length, content_type: 'application/gzip' } });
    expect((await report(sized(CRASH_LOG_MAX_BYTES))).statusCode).toBe(200);
    const { signature_hash: _, ...unsigned } = crash();
    for (const wrong of [
      sized(CRASH_LOG_MAX_BYTES + 1),
      sized(0),
      sized(1.5),
      unsigned,
      crash({ log: { content_length: 1, content_type: 'text/html' as 'text/plain' } }),
    ]) {
      const refused = await report(wrong);
      expect([refused.statusCode, errorCode(refused)]).toEqual([400, 'invalid_request']);
    }
    const unknown = await report(crash({ game: 'no-such-game' }));
    expect([unknown.statusCode, errorCode(unknown)]).toEqual([404, 'game_not_found']);
  });

  it('gives a report that is sent again the same answer, or another URL under a new key', async () => {
    const one = crash();
    const first = await report(one, { key: 'crash-1' });
    game.clock.now = later(20);
    const same = await report(one, { key: 'crash-1', at: 1 });
    expect(same.body).toBe(first.body);
    // That URL has run out by now, and the game could not send the log.
    const again = await report(one, { key: 'crash-2' });
    expect(send(uploadOf(first), { now: later(20) })).toBe(403);
    expect(send(uploadOf(again), { now: later(20) })).toBe(200);
    const path = (answer: typeof first) => new URL(uploadOf(answer)?.url ?? '').pathname;
    expect(path(again)).toBe(path(first));
    // Somebody else's install under the same ID is told that there is nothing to send.
    const other = await report({ ...one, install_id: randomUUID() });
    expect(other.json()).toEqual({ crash_id: one.crash_id, upload: null });
    expect((await kept(one.crash_id))?.install_id).toBe(one.install_id);
  });

  it('keeps what an activated game says under the install of its token', async () => {
    const pc = await game.device(await game.licence('purchase'));
    const { log: _, ...bare } = crash();
    const answer = await report(bare, { from: pc });
    expect(answer.json()).toEqual({ crash_id: bare.crash_id, upload: null });
    expect(await kept(bare.crash_id)).toEqual({ install_id: pc.installId, log_object_key: null });
    const elsewhere = await report(crash({ game: 'cozy' }), { from: pc });
    expect([elsewhere.statusCode, errorCode(elsewhere)]).toEqual([403, 'wrong_game']);
    // A token that does not hold is refused here too. The game then leaves it out.
    const stale = await report(crash(), { from: { ...pc, token: 'not.a.token' } });
    expect([stale.statusCode, errorCode(stale)]).toEqual([401, 'licence_invalid']);
  });

  it('takes less from an install before it is activated than after (plan 3.10)', async () => {
    const { ip, account } = ROUTE_LIMITS['crash.upload'];
    const codesOf = async (times: number, act: () => ReturnType<typeof report>) => {
      const codes = [];
      for (let i = 0; i < times; i += 1) codes.push(errorCode(await act()) ?? 'taken');
      return codes;
    };
    const taken = (times: number) => Array<string>(times).fill('taken');
    // One install, from wherever it is.
    const install_id = randomUUID();
    const one = await codesOf(account.limit + 1, () => report(crash({ install_id })));
    expect(one).toEqual([...taken(account.limit), 'rate_limited']);
    // One address, whatever the installs are called.
    const many = await codesOf(ip.limit + 1, () => report(crash(), { ip: '203.0.113.9' }));
    expect(many).toEqual([...taken(ip.limit), 'rate_limited']);

    // An activated device has its own, and an address that is full does not matter to it.
    const pc = await game.device(await game.licence());
    const { limit } = ROUTE_LIMITS['crash.licensed'].account;
    expect(limit).toBeGreaterThan(account.limit);
    const known = await codesOf(limit + 1, () => report(crash(), { from: pc, ip: '203.0.113.9' }));
    expect(known).toEqual([...taken(limit), 'rate_limited']);
    const next = await report(crash(), { from: await game.device(await game.licence()) });
    expect(next.statusCode).toBe(200);
  });

  it('writes no URL of the bucket to a log line, and nothing of the player', async () => {
    const one = crash();
    await report(one);
    const log = game.lines.join('');
    expect(log).toContain('"url":"/v1/game/crashes"');
    expect(log).not.toMatch(/X-Amz|digitaloceanspaces/);
    expect(log).not.toContain(one.install_id);
  });
});
