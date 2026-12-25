import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { GAME_OPERATION_IDS, type DeviceCodeResponse } from '@sp/api-contract';
import { BADGE_POLL_SECONDS, LICENCE_TOKEN_DAYS } from '@sp/config';
import { buildTypes } from '@sp/domain/game';
import { describe, expect, it, onTestFinished } from 'vitest';

import { readTestKeys } from './cli';
import { conformance } from './command';
import { MockWorld } from './mock-world';
import { SCENARIOS } from './scenarios';
import type { MockState } from './script';
import { GAME, shippedKeys } from './world';

const REPOSITORY = join(import.meta.dirname, '..', '..', '..');
const checklist = readFileSync(join(REPOSITORY, 'docs', 'sdk-integration-checklist.md'), 'utf8');
const all = (pattern: RegExp): string[] =>
  [...checklist.matchAll(pattern)].map((match) => match[1] ?? match[0]);

describe('docs/sdk-integration-checklist.md', () => {
  it('covers what the plan asks for, and every step has its check', () => {
    expect(all(/^## \d+\. (.+)$/gm)).toEqual([
      ...['Install', 'Keys', 'Activation', 'Licence agreement', 'Updates', 'Playtime', 'Chapters'],
      ...[
        'Crash logs',
        'Badge',
        'Conformance run',
        'For the store page',
        'The build for the store',
      ],
      'The whole way once',
    ]);
    const steps = checklist.split(/^- \[ \] /m).slice(1);
    expect(steps.length).toBeGreaterThan(40);
    for (const step of steps) expect(step.match(/^ {2}- Check: ./gm), step).toHaveLength(1);
  });

  it('names only files, scenarios, requests and keys that there are', async () => {
    const paths = all(/`((?:docs|sdks|packages)\/[^`]*)`/g);
    expect(paths.length).toBeGreaterThan(8);
    expect(paths.filter((path) => !existsSync(join(REPOSITORY, path)))).toEqual([]);

    const scenarios = all(/Scenarios? (`[^.]+`)\./g).flatMap((ids) => ids.match(/[a-z-]{4,}/g));
    expect(scenarios.length).toBeGreaterThan(6);
    const known = SCENARIOS.map(({ id }) => id);
    expect(scenarios.filter((id) => !known.includes(id ?? ''))).toEqual([]);

    const requests = all(/`([a-z]+[A-Z][A-Za-z]+)`/g).filter((name) => !name.startsWith('bUse'));
    expect(requests).toContain('startSession');
    const asked = [...GAME_OPERATION_IDS, 'uploadFile'] as string[];
    expect(requests.filter((name) => !asked.includes(name))).toEqual([]);

    const keys = await readTestKeys();
    const shipped = [...shippedKeys(keys, 'licence'), ...shippedKeys(keys, 'release')];
    expect(all(/`(TEST-[a-z-]+)`/g)).toEqual(shipped.map(({ kid }) => kid));
    expect(checklist).toContain(`\`${new MockWorld(keys).issuer}\``);
    expect(checklist).toContain(`\`${GAME}\`, whatever your game is`);
  });

  it('gives commands that `pnpm conformance` understands', async () => {
    const commands = all(/pnpm conformance ([^`\n]+)/g);
    expect(new Set(commands.map((command) => command.split(' ')[0]))).toEqual(
      new Set(['mock', 'run', 'list']),
    );
    for (const command of commands) {
      const args = command.split(' ');
      if (args[0] !== 'list') args.push('--port', '0');
      const code = await conformance(args, { say: () => undefined, stop: AbortSignal.abort() });
      // Nobody starts a game here, so a run ends without one: 1. 2 means "not understood".
      expect([command, code]).toEqual([command, args[0] === 'run' ? 1 : 0]);
    }
  });

  it('gives commands that the test server understands, one after the other', async () => {
    const said: string[] = [];
    const stop = new AbortController();
    const args = ['mock', '--port', '0'];
    const done = conformance(args, { say: (line) => said.push(line), stop: stop.signal });
    onTestFinished(async () => {
      stop.abort();
      await done;
    });
    await expect.poll(() => said.length).toBe(1);
    const url = /http:\/\/127\.0\.0\.1:\d+/.exec(said[0] ?? '')?.[0] ?? '';
    const post = async (path: string, body: object) => {
      const answer = await fetch(url + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: answer.status, body: (await answer.json()) as unknown };
    };
    /** The code that a new install shows. */
    const userCode = async () => {
      const install_id = randomUUID();
      const { body } = await post('/v1/game/device-codes', {
        ...{ game: GAME, install_id, platform: 'windows', device_name: 'My computer' },
      });
      return (body as DeviceCodeResponse).user_code;
    };

    const commands = all(/\{"do": [^}]+\}/g).map(
      (text) => JSON.parse(text) as { do: string; user_code?: string },
    );
    expect(commands.length).toBeGreaterThan(20);
    for (const command of commands) {
      // While something is broken, no install gets a code.
      if (command.user_code) await post('/mock', { do: 'mend' });
      const sent = command.user_code ? { ...command, user_code: await userCode() } : command;
      const { status, body } = await post('/mock', sent);
      expect([command, status]).toEqual([command, 200]);
      const state = Object.keys(body as MockState);
      expect(state).toEqual(expect.arrayContaining(['played_minutes', 'chapters', 'crashes']));
    }
  });

  it('keeps to the numbers of the code', async () => {
    const say: string[] = [];
    await conformance([], { say: (line) => say.push(line) });
    const [, port] = /mock \[--port (\d+)\]/.exec(say.join('\n')) ?? [];
    expect(new Set(all(/127\.0\.0\.1:(\d+)/g))).toEqual(new Set([port]));

    const [windows, macos] = all(/that a player can open:\*\* (.+)$/gm)[0]?.split('Windows') ?? [];
    const types = (text = '') => [...text.matchAll(/`\.([a-z]+)`/g)].map(([, type]) => type).sort();
    expect(types(windows)).toEqual([...buildTypes('windows')].sort());
    expect(types(macos)).toEqual([...buildTypes('macos')].sort());

    // The day before a licence token runs out, as `offline-token` has it.
    expect(checklist).toContain(`the computer ${LICENCE_TOKEN_DAYS - 1} days ahead`);
    expect(BADGE_POLL_SECONDS).toBe(30);
    expect(checklist).toContain('within half a minute');
  });
});
