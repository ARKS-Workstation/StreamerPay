import { randomUUID } from 'node:crypto';

import { GAME_OPERATION_IDS, type DeviceCodeResponse, type TokenResponse } from '@sp/api-contract';
import { describe, expect, it, onTestFinished } from 'vitest';

import { conformance } from './command';
import type { Command, Screen } from './control';
import { SCENARIOS } from './scenarios';
import type { MockState } from './script';

/** Runs a command to its end. */
async function run(...args: string[]): Promise<{ code: number; said: string }> {
  const lines: string[] = [];
  const code = await conformance(args, { say: (line) => lines.push(line) });
  return { code, said: lines.join('\n') };
}

/** Starts a command that runs on, and gives the address it says. */
async function start(...args: string[]) {
  const lines: string[] = [];
  const stop = new AbortController();
  const done = conformance([...args, '--port', '0'], {
    say: (line) => lines.push(line),
    stop: stop.signal,
  });
  await expect.poll(() => lines.length).toBeGreaterThan(0);
  const [, url = ''] = /(http:\/\/127\.0\.0\.1:\d+)/.exec(lines[0] ?? '') ?? [];
  return { url, lines, done, stop: () => stop.abort() };
}

const post = (url: string, body: unknown) =>
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

describe('pnpm conformance', () => {
  it('lists the scenarios', async () => {
    const { code, said } = await run('list');
    expect(code).toBe(0);
    for (const { id, title } of SCENARIOS) expect(said).toContain(`${id}\n    ${title}`);
  });

  it('says how it is used when it does not understand', async () => {
    for (const [args, reason] of [
      [[], 'Usage: '],
      [['help'], 'Usage: '],
      [['run', '--port', 'x'], 'x is no port.'],
      [['run', '--port', '70000'], '70000 is no port.'],
      [['run', '--only', 'activation,flying'], 'There is no scenario named flying.'],
      [['mock', '--fast'], "Unknown option '--fast'"],
    ] as const) {
      const { code, said } = await run(...args);
      expect([code, said.startsWith(reason)], said).toEqual([2, true]);
      expect(said).toContain('Usage: pnpm conformance <command>');
    }
  });

  it('runs a game through the scenarios, and fails when the game does', async () => {
    const { url, lines, done } = await start('run', '--only', 'activation,crash-log');
    const screen: Screen = {
      ...{ may_play: false, licence: null, eula: null, activation: null, go_online: false },
      licence_over: false,
      ...{ update: null, opened: [], asks_for_crash_log: false, badge: null },
    };
    let answer: object = {};
    for (;;) {
      const command = (await (await post(`${url}/control`, answer)).json()) as Command;
      if (command.do === 'finish') break;
      if (command.do === 'activate') await fetch(`${url}/v1/hello`);
      answer = { id: command.id, screen };
    }
    expect(await done).toBe(1);
    expect(lines.slice(1)).toEqual([
      `FAILED  activation: ${SCENARIOS[0]?.title}\n` +
        '        It asks for no device code when the player wants to activate it.\n' +
        '        Its last requests:\n' +
        '          2027-03-01T08:00:00.000Z GET /v1/hello: 404 not_found',
      expect.stringMatching(/^FAILED {2}crash-log: .+\n {8}It asks for no device code/),
      '\nIt fails 2 of 2 scenarios.',
    ]);
  });

  it('stops when it is told to, before a game has come', async () => {
    const { done, stop } = await start('run');
    stop();
    expect(await done).toBe(1);
  });
});

describe('the mock server by itself', () => {
  const mock = async () => {
    const { url, done, stop } = await start('mock');
    onTestFinished(async () => {
      stop();
      expect(await done).toBe(0);
    });
    const install = randomUUID();
    const move = async (command: object): Promise<MockState> => {
      const answer = await post(`${url}/mock`, command);
      const said = (await answer.json()) as MockState & { error?: string };
      if (answer.status !== 200) throw new Error(said.error);
      return said;
    };
    const ask = async <Body>(path: string, body?: object, licence?: string) => {
      const answer = await fetch(`${url}/v1/game${path}`, {
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
        headers: {
          'content-type': 'application/json',
          ...(licence ? { authorization: `Bearer ${licence}` } : {}),
        },
      });
      return { status: answer.status, body: (await answer.json()) as Body };
    };
    const getCodes = async () => {
      const wanted = { game: 'horror', install_id: install, platform: 'windows' };
      const { body } = await ask<DeviceCodeResponse>('/device-codes', {
        ...{ ...wanted, device_name: 'Core tests' },
      });
      return body;
    };
    const collect = ({ device_code, eula }: DeviceCodeResponse) =>
      ask<TokenResponse & { error?: { code: string } }>('/token', {
        ...{ device_code, install_id: install, eula_version: eula.version },
      });
    return { url, move, ask, getCodes, collect };
  };
  const windows = (channel = 'stable') =>
    `/horror/manifest?platform=windows&channel=${channel}&version=1.2.0`;

  it('goes by the clock of this computer until a test sets it', async () => {
    const { move } = await mock();
    const { now } = await move({ do: 'look' });
    expect(Math.abs(Date.parse(now) - Date.now())).toBeLessThan(60_000);
    const set = '2027-03-01T08:00:00.000Z';
    expect((await move({ do: 'clock', now: set })).now).toBe(set);
    expect((await move({ do: 'reset', now: '2028-01-01T00:00:00Z' })).now).toMatch(/^2028-01-01/);
    expect((await move({ do: 'reset' })).now).toMatch(/^20\d\d-/);
    expect((await move({ do: 'look' })).now).not.toMatch(/^2028/);
  });

  it('lets a test play the person, the company and the streamer', async () => {
    const { move, ask, getCodes, collect } = await mock();
    await move({ do: 'reset', kind: 'creator' });
    const denied = await getCodes();
    await move({ do: 'turn_down', user_code: denied.user_code });
    expect((await collect(denied)).body.error?.code).toBe('access_denied');
    await move({ do: 'change_eula', version: '2.0.0' });
    const codes = await getCodes();
    expect(codes.eula.version).toBe('2.0.0');
    await move({ do: 'approve', user_code: codes.user_code });
    const { licence_token: licence } = (await collect(codes)).body;

    await move({ do: 'publish', version: '1.3.0', manifest_seq: 7 });
    const { body: signed } = await ask<{ payload_b64: string }>(windows(), undefined, licence);
    expect(JSON.parse(Buffer.from(signed.payload_b64, 'base64').toString())).toMatchObject({
      ...{ version: '1.3.0', manifest_seq: 7, required: false, min_supported: '1.0.0', notes: '' },
    });
    await move({
      ...{ do: 'publish', version: '1.4.0', manifest_seq: 8 },
      ...{ required: true, min_supported: '1.2.0', notes: 'New.' },
    });
    const { body: next } = await ask<{ payload_b64: string }>(windows(), undefined, licence);
    expect(JSON.parse(Buffer.from(next.payload_b64, 'base64').toString())).toMatchObject({
      ...{ version: '1.4.0', required: true, min_supported: '1.2.0', notes: 'New.' },
    });

    await move({ do: 'set_badge', enabled: true, sale_flash: true });
    const badge = await ask('/creator-badge', undefined, licence);
    expect(badge.body).toMatchObject({ enabled: true, sale_flash: true });
    const events = async (since: string) =>
      (
        await ask<{ cursor: string; events: object[] }>(
          `/creator-badge/events${since}`,
          undefined,
          licence,
        )
      ).body;
    const { cursor } = await events('');
    await move({ do: 'sell' });
    expect((await events(`?since=${cursor}`)).events).toHaveLength(1);

    const event = {
      ...{ event_id: randomUUID(), type: 'chapter', chapter_id: 'ch1' },
      occurred_at: new Date().toISOString(),
    };
    await ask('/events', { events: [event] }, licence);
    const crash = {
      ...{ crash_id: randomUUID(), game: 'horror', install_id: randomUUID(), version: '1.2.0' },
      ...{ platform: 'windows', occurred_at: event.occurred_at, signature_hash: 'c0'.repeat(32) },
    };
    await ask('/crashes', crash);
    expect(await move({ do: 'look' })).toMatchObject({
      ...{ chapters: ['ch1'], played_minutes: 0 },
      crashes: [{ id: crash.crash_id, signature_hash: crash.signature_hash }],
    });

    await move({ do: 'remove_device' });
    const removed = await ask<{ error: { code: string } }>(windows(), undefined, licence);
    expect(removed.body.error.code).toBe('licence_revoked');
    await move({ do: 'end_licence' });
    const ended = await ask<{ error: { code: string } }>(windows(), undefined, licence);
    expect(ended.body.error.code).toBe('licence_ended');
  });

  it('breaks what it is told to, and tells what it has seen', async () => {
    const { move, ask, getCodes } = await mock();
    await move({ do: 'reset', now: '2027-03-01T08:00:00Z' });
    await move({
      ...{ do: 'break', kind: 'answer', status: 429, times: 1, on: ['getManifest'] },
      ...{ headers: { 'retry-after': '7' }, body: { error: { code: 'rate_limited' } } },
    });
    expect((await ask(windows())).status).toBe(429);
    expect((await ask(windows())).status).toBe(401);
    await move({ do: 'break', kind: 'down' });
    await expect(getCodes()).rejects.toThrow('is not valid JSON');
    await move({ do: 'mend' });
    await getCodes();
    const { requests } = await move({ do: 'look' });
    expect(requests.map(({ asked, status, code }) => [asked, status, code])).toEqual([
      ['getManifest', 429, null],
      ['getManifest', 401, 'licence_required'],
      ['createDeviceCode', 503, null],
      ['createDeviceCode', 200, null],
    ]);
    expect(requests[3]).toMatchObject({
      ...{ at: '2027-03-01T08:00:00.000Z', method: 'POST', path: '/v1/game/device-codes' },
      ...{ headers: { 'content-type': 'application/json' }, body: { game: 'horror' } },
    });
    expect((await move({ do: 'reset' })).requests).toEqual([]);
    // Every request of the contract can be broken.
    await move({ do: 'break', kind: 'hold', on: [...GAME_OPERATION_IDS, 'uploadFile'], times: 1 });
  });

  it('says what is wrong with a command', async () => {
    const { move } = await mock();
    for (const [command, message] of [
      [{}, /^`do` is one of look, reset, clock, /],
      [null, /^`do` is one of look, reset, clock, /],
      [{ do: 'toString' }, /^`do` is one of /],
      [{ do: 'clock' }, /^`clock`: must have required properties now$/],
      [{ do: 'clock', now: 'noon' }, /^`clock`: now must match/],
      [{ do: 'reset', kind: 'free' }, /^`reset`: kind must be/],
      [{ do: 'reset', at: 'noon' }, /^`reset` has no `at`$/],
      [{ do: 'break', kind: 'down', on: ['fly'] }, /^`break`: on\/0 must be/],
      [{ do: 'approve', user_code: 'WDJBMJHT' }, /^no activation waits under WDJBMJHT$/],
    ] as const) {
      await expect(move(command as object), JSON.stringify(command)).rejects.toThrow(message);
    }
  });
});
