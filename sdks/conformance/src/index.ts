/**
 * @sp/conformance: Mock game API server and the test suite every engine SDK must pass (plan 8.6).
 * So far it holds the test vectors for signed manifests and licence tokens, in `vectors/`.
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
