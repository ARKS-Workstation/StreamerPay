/**
 * @sp/domain/game: signing and checking release manifests and licence tokens (plan 8.3, 8.4). They
 * are checked against the contract's schemas, which take long to load, so this is an entry of its
 * own: the web app imports @sp/domain on every page and needs none of it.
 */
export {
  acceptManifest,
  buildManifest,
  compareVersions,
  ManifestError,
  oldestPlaying,
  signManifest,
  verifyManifest,
  type ManifestRefusal,
  type ManifestVerdict,
  type NewManifest,
  type ReleaseTarget,
} from './manifests';
export {
  LicenceTokenError,
  loadLicenceKeys,
  signLicenceToken,
  verifyLicenceToken,
  type LicenceKeys,
  type LicenceTokenCheck,
  type LicenceTokenRefusal,
  type LicenceTokenVerdict,
  type NewLicenceToken,
} from './licence-tokens';
export {
  buildObjectKey,
  buildType,
  buildTypes,
  checkStoredManifest,
  isBuildObjectKey,
  loadReleaseKeys,
  manifestObjectKey,
  readRegisteredRelease,
  readReleaseListing,
  readReleaseRegistration,
  type ListedRelease,
  type RegisteredRelease,
  type ReleaseKeys,
  type ReleaseListing,
  type ReleaseProblem,
  type ReleaseRegistration,
  type StoredManifest,
} from './releases';
