import { describe, expect, it } from 'vitest';

import { readTestKeys } from '../src/cli';
import { conformance } from '../src/command';
import { MockWorld } from '../src/mock-world';
import { runInProcess } from '../src/runner';
import { SCENARIOS } from '../src/scenarios';
import { playSample } from './sample';

const keys = await readTestKeys();

describe('the reference client against the mock server', () => {
  it.each(SCENARIOS)('$id: $title', { timeout: 30_000 }, async (scenario) => {
    const world = new MockWorld(keys);
    const [result] = await runInProcess(playSample, { world, keys, scenarios: [scenario] });
    expect(result).toEqual({ id: scenario.id, title: scenario.title, ok: true });
  });

  it('passes `pnpm conformance run`', { timeout: 30_000 }, async () => {
    const lines: string[] = [];
    const args = ['run', '--port', '0', '--only', 'activation,older-manifest'];
    const done = conformance(args, { say: (line) => lines.push(line) });
    await expect.poll(() => lines.length).toBe(1);
    const [, runner = ''] = /(http:\/\/127\.0\.0\.1:\d+)/.exec(lines[0] ?? '') ?? [];
    await playSample(runner);
    expect(await done).toBe(0);
    expect(lines.slice(1)).toEqual([
      expect.stringMatching(/^ok {6}activation: /),
      expect.stringMatching(/^ok {6}older-manifest: /),
      '\nIt passes all 2 scenarios.',
    ]);
  });
});
