/**
 * @sp/conformance: Mock game API server and the test suite every engine SDK must pass (plan 8.6).
 * `vectors/` holds the signed manifests and licence tokens that the core tests of each SDK read.
 */
export {
  buildVectors,
  type KeysFile,
  type ManifestsFile,
  type SequencesFile,
  type TestKey,
  type TokensFile,
  type Vectors,
} from './vectors';
export { readTestKeys } from './cli';
export { ControlDesk, type GameConfig, type Screen } from './control';
export { FileStore } from './files';
export { MockWorld } from './mock-world';
export { runInProcess, runScenarios, type Result } from './runner';
export { SCENARIOS, type Scenario } from './scenarios';
export { openWire, type Exchange, type OpenWire } from './wire';
export {
  GAME,
  type PublishedRelease,
  type WireAnswer,
  type WireRequest,
  type World,
} from './world';
