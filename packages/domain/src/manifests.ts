import { ReleaseManifest, SignedManifest, type Channel, type Platform } from '@sp/api-contract';
import { Value } from 'typebox/value';

import { TrustedKeys, type SigningKey } from './signing-keys';

/**
 * Release manifests (plan 8.4, T59; AT-32, AT-33): built and signed on a founder's machine, and
 * checked by every game. The signature covers the exact bytes of the manifest, which travel as they
 * are, so nobody ever has to write the same JSON again to check it.
 */

/** Which releases a build follows. */
export interface ReleaseTarget {
  game: string;
  platform: Platform;
  channel: Channel;
}

export interface NewManifest extends ReleaseTarget {
  version: string;
  required: boolean;
  /** The oldest version still supported. */
  minSupported: string;
  /** Bytes. */
  size: number;
  /** What is new, for the player. */
  notes: string;
  /** Of the build, in lowercase hex. */
  sha256: string;
  issuedAt: Date;
  expiresAt: Date;
  /** Higher than every manifest before it for this game, platform and channel. */
  manifestSeq: number;
}

export class ManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManifestError';
  }
}

/** The manifest as the bytes to sign and send. Refuses one that would harm the players it reaches. */
export function buildManifest(input: NewManifest): Buffer {
  const manifest: ReleaseManifest = {
    game: input.game,
    platform: input.platform,
    channel: input.channel,
    version: input.version,
    required: input.required,
    min_supported: input.minSupported,
    size: input.size,
    notes: input.notes.replace(/\r\n?/g, '\n'),
    sha256: input.sha256,
    issued_at: toTimestamp(input.issuedAt),
    expires_at: toTimestamp(input.expiresAt),
    manifest_seq: input.manifestSeq,
  };
  const [problem] = Value.Errors(ReleaseManifest, manifest);
  if (problem) {
    const field = problem.instancePath.slice(1);
    throw new ManifestError(`The manifest's ${field || 'content'} ${problem.message}`);
  }
  if (input.expiresAt <= input.issuedAt) {
    throw new ManifestError('The manifest expires before it is issued');
  }
  // Every player would be told to update, and told so again after updating.
  if (compareVersions(manifest.min_supported, manifest.version) > 0) {
    throw new ManifestError('The oldest supported version is newer than the release itself');
  }
  return Buffer.from(JSON.stringify(manifest), 'utf8');
}

/**
 * Signs exactly these bytes, and packs them with their signature and the key's ID. The result is
 * read back the way a game reads it, so the release key never signs what no game would accept.
 */
export function signManifest(bytes: Buffer, key: SigningKey): SignedManifest {
  const signed = {
    payload_b64: bytes.toString('base64'),
    sig_b64: key.sign(bytes).toString('base64'),
    key_id: key.kid,
  };
  const verdict = verifyManifest(signed, new TrustedKeys([key]));
  if (!verdict.ok) throw new ManifestError(`Games would refuse this manifest: ${verdict.reason}`);
  return signed;
}

export type ManifestRefusal =
  'malformed' | 'unknown_key' | 'bad_signature' | 'wrong_target' | 'expired' | 'older_sequence';

export type ManifestVerdict =
  { ok: true; manifest: ReleaseManifest } | { ok: false; reason: ManifestRefusal };

const refuse = (reason: ManifestRefusal): ManifestVerdict => ({ ok: false, reason });

/**
 * Whether a trusted key signed this manifest, and what it says. The signature is checked on the
 * bytes as they came, before anything reads them.
 */
export function verifyManifest(signed: unknown, trusted: TrustedKeys): ManifestVerdict {
  if (!Value.Check(SignedManifest, signed)) return refuse('malformed');
  const payload = fromBase64(signed.payload_b64);
  const signature = fromBase64(signed.sig_b64);
  if (!payload || !signature) return refuse('malformed');
  if (!trusted.has(signed.key_id)) return refuse('unknown_key');
  if (!trusted.verify(signed.key_id, payload, signature)) return refuse('bad_signature');
  const manifest = parseJson(payload);
  return Value.Check(ReleaseManifest, manifest) ? { ok: true, manifest } : refuse('malformed');
}

/**
 * Whether a game takes this manifest (the five steps the contract gives with `SignedManifest`). It
 * has to be for this game, platform and channel, not expired, and no older than the last one the
 * game accepted, so that an old signed manifest cannot be played back. Refused, whatever the reason,
 * the game keeps the version it runs and the sequence it remembers.
 */
export function acceptManifest(
  signed: unknown,
  check: {
    trusted: TrustedKeys;
    target: ReleaseTarget;
    now: Date;
    /** The highest `manifest_seq` accepted so far for this target; null for none. */
    lastSeq: number | null;
  },
): ManifestVerdict {
  const verdict = verifyManifest(signed, check.trusted);
  if (!verdict.ok) return verdict;
  const { manifest } = verdict;
  const { game, platform, channel } = check.target;
  if (manifest.game !== game || manifest.platform !== platform || manifest.channel !== channel) {
    return refuse('wrong_target');
  }
  if (Date.parse(manifest.expires_at) <= check.now.getTime()) return refuse('expired');
  if (check.lastSeq !== null && manifest.manifest_seq < check.lastSeq) {
    return refuse('older_sequence');
  }
  return verdict;
}

/**
 * The oldest version that may go on playing once a release is out: the release's own, if everyone has
 * to have it, and otherwise the one it names.
 */
export const oldestPlaying = ({
  version,
  required,
  min_supported,
}: Pick<ReleaseManifest, 'version' | 'required' | 'min_supported'>): string =>
  required ? version : min_supported;

/** Whole seconds, as the contract's examples write them. */
const toTimestamp = (date: Date): string => date.toISOString().replace(/\.\d{3}Z$/, 'Z');

/** Standard base64, padded and written the one right way, so no two texts give the same bytes. */
function fromBase64(text: string): Buffer | null {
  const bytes = Buffer.from(text, 'base64');
  return bytes.toString('base64') === text ? bytes : null;
}

function parseJson(bytes: Buffer): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
}

/**
 * Orders two versions as SemVer 2.0 does: by their numbers, a pre-release (`1.3.0-early.2`) before
 * the release it leads to, and a build label (`1.3.0+7`) as no difference.
 */
export function compareVersions(a: string, b: string): number {
  const [left, right] = [parseVersion(a), parseVersion(b)];
  for (const [i, number] of left.numbers.entries()) {
    const other = right.numbers[i] ?? 0n;
    if (number !== other) return number < other ? -1 : 1;
  }
  if (left.labels.length === 0 || right.labels.length === 0) {
    return Math.sign(right.labels.length - left.labels.length);
  }
  for (const [i, label] of left.labels.entries()) {
    const other = right.labels[i];
    if (other === undefined) return 1;
    const order = compareLabels(label, other);
    if (order !== 0) return order;
  }
  return left.labels.length < right.labels.length ? -1 : 0;
}

function parseVersion(version: string): { numbers: bigint[]; labels: string[] } {
  const [core = '', ...labels] = version.replace(/\+.*$/, '').split('-');
  return {
    numbers: core.split('.').map(BigInt),
    labels: labels.length > 0 ? labels.join('-').split('.') : [],
  };
}

function compareLabels(a: string, b: string): number {
  const [aNumber, bNumber] = [/^\d+$/.test(a), /^\d+$/.test(b)];
  // Numbers come before words.
  if (aNumber !== bNumber) return aNumber ? -1 : 1;
  const [left, right] = aNumber ? [BigInt(a), BigInt(b)] : [a, b];
  return left === right ? 0 : left < right ? -1 : 1;
}
