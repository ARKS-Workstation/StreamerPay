import { readTestKeys } from './cli';
import { MockWorld } from './mock-world';
import { worldSuite } from './world-suite';

const keys = await readTestKeys();
const world = new MockWorld(keys);

worldSuite('the mock server', { world: () => world, keys });
