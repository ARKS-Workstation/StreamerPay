import { readTestKeys, runInProcess, SCENARIOS } from '@sp/conformance';
import { playSample } from '@sp/conformance/reference';
import { worldSuite } from '@sp/conformance/world-suite';
import { describe, expect, it } from 'vitest';

import { useRealWorld } from './real-world';

const keys = await readTestKeys();
const world = useRealWorld(keys);

worldSuite('the real API', { world: () => world, keys });

describe('the reference client against the real API', () => {
  it.each(SCENARIOS)('$id: $title', { timeout: 60_000 }, async (scenario) => {
    const [result] = await runInProcess(playSample, { world, keys, scenarios: [scenario] });
    expect(result).toEqual({ id: scenario.id, title: scenario.title, ok: true });
  });
});
