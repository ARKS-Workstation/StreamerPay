import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';

import type { Platform, ReleaseManifest, SignedManifest } from '@sp/api-contract';
import {
  EnvironmentError,
  loadEnvironment,
  MANIFEST_VALID_DAYS,
  releaseToolEnvironmentSchema,
  type ReleaseToolEnvironment,
} from '@sp/config';
import { SigningKey } from '@sp/domain';
import {
  buildManifest,
  buildObjectKey,
  buildType,
  buildTypes,
  compareVersions,
  isBuildObjectKey,
  loadReleaseKeys,
  ManifestError,
  manifestObjectKey,
  oldestPlaying,
  signManifest,
  verifyManifest,
  type ListedRelease,
  type NewManifest,
  type ReleaseKeys,
  type ReleaseTarget,
} from '@sp/domain/game';
import { buildsStorage, FileChangedError, type ObjectStorage } from '@sp/integrations/storage';

import { CommandError, openKeyFile } from './keys';
import { releaseConsole, type ReleaseConsole } from './release-console';
import type { Terminal } from './terminal';

/**
 * Publishing a build, signing the last one again, and going back to an older one (plan 8.4). The
 * manifest is written and signed here, on the founder's computer, with the release key that no
 * server ever has. The build goes to the private `builds` bucket and the release into the console,
 * where it waits: the stored file is checked, and then a founder publishes it. Players see nothing
 * before that.
 *
 * The key signs nothing on the console's word alone. What was signed so far is read from the
 * manifests themselves, those in the bucket too, and which of them players have is something that
 * only the console can say. So before anything is signed, the person sees what it is and how it
 * differs, and names the version.
 */

/** What the commands use besides the terminal, so that tests can stand in for it. */
export interface ReleaseTools {
  env: Record<string, string | undefined>;
  /** The company's public release keys, as this copy of the repository lists them. */
  keys: ReleaseKeys;
  clock: () => Date;
  pause: (ms: number) => Promise<void>;
  /** Aborted by Ctrl+C. */
  stop?: AbortSignal | undefined;
}

export const releaseTools = (stop?: AbortSignal): ReleaseTools => ({
  env: process.env,
  keys: loadReleaseKeys(),
  clock: () => new Date(),
  pause: (ms) => new Promise((done) => setTimeout(done, ms)),
  stop,
});

export interface PublishInput extends ReleaseTarget {
  version: string;
  build: string;
  notes: string;
  key: string;
  /** The oldest that plays under the release before it, if not given. */
  minSupported?: string | undefined;
  required: boolean;
  /** Sends the file even if the bucket has it. */
  uploadAgain: boolean;
  /** Players may have this very file already, under another version. */
  sameFile: boolean;
}

export interface RollbackInput extends ReleaseTarget {
  /** The version to go back to. */
  to: string;
  key: string;
  /** The older release's own notes, if not given. */
  notes?: string | undefined;
  /** No older than what plays now, if not given. */
  minSupported?: string | undefined;
  /** The person's own copy of the build, to be sent again. */
  build?: string | undefined;
  required: boolean;
  /** The build may be from before the release key was changed, and then it trusts the old one. */
  trustFormerKey: boolean;
}

export interface RenewInput extends ReleaseTarget {
  /** The version that players have, as the person knows it. */
  version: string;
  key: string;
  build?: string | undefined;
  /** Has everyone update to it now. Without it, that stays as it is. */
  required: boolean;
}

/** A manifest before it is signed. */
type Draft = Omit<NewManifest, 'issuedAt' | 'expiresAt' | 'manifestSeq'>;

export async function publish(
  input: PublishInput,
  terminal: Terminal,
  tools: ReleaseTools,
): Promise<void> {
  const build = resolve(terminal.cwd, input.build);
  const { size, type } = await checkBuild(build, input.platform);
  const draft: Draft = {
    ...targetOf(input),
    version: input.version,
    required: input.required,
    minSupported: input.minSupported ?? input.version,
    size,
    notes: await readNotes(resolve(terminal.cwd, input.notes)),
    sha256: '0'.repeat(64),
  };
  // Whatever is wrong with the words of it, before anyone types a passphrase.
  written(draft, 1, tools.clock());

  const desk = await openDesk(input, terminal, tools);
  const live = desk.published()?.manifest;
  if (live && compareVersions(input.version, live.version) < 0) {
    throw new CommandError(
      `Players already have ${live.version}. Give this build a higher version, or go ` +
        'back to an older one with `release-cli rollback`.',
    );
  }
  if (live && !input.minSupported) {
    const left = desk
      .had()
      .find(({ manifest }) => compareVersions(manifest.version, live.version) > 0);
    if (live.required && !input.required && left) {
      throw new CommandError(
        `Players had to go back to ${live.version} from ${left.manifest.version}, and that one must ` +
          'not play again by accident. Say what may play: with --required only this build, or name ' +
          'the oldest version with --min-supported.',
      );
    }
    draft.minSupported = oldestPlaying(live);
  }

  draft.sha256 = await hashOf(build, size, terminal, tools.stop);
  const taken = desk.releases.find(
    ({ manifest, publishedAt }) =>
      publishedAt &&
      compareVersions(manifest.version, input.version) === 0 &&
      manifest.sha256 !== draft.sha256,
  );
  if (taken) {
    throw new CommandError(
      `Players already have another build with version ${taken.manifest.version}. Give this one a ` +
        'new version.',
    );
  }
  const known = desk.releases.find(
    ({ manifest, publishedAt }) =>
      publishedAt &&
      manifest.sha256 === draft.sha256 &&
      compareVersions(manifest.version, input.version) !== 0,
  );
  if (known && !input.sameFile) {
    throw new CommandError(
      `Players have this very file already, as ${known.manifest.version}. A game goes by the version ` +
        `that is built into it, so it would ask for ${input.version} for ever. Build it again with ` +
        `its new version. If this build does call itself ${input.version}, and ` +
        `${known.manifest.version} was the mistake, add --same-file.`,
    );
  }

  const objectKey = buildObjectKey(draft, type);
  await desk.release(draft, objectKey, async () => {
    if (desk.spoilt(objectKey)) {
      terminal.say('The bucket has a wrong file for this build, so it is replaced.\n');
    } else if (!input.uploadAgain && (await inBucket(desk.storage.sizeOf(objectKey))) === size) {
      terminal.say('The bucket has this build already. --upload-again sends it once more.\n');
      return;
    }
    await send(desk.storage, objectKey, { file: build, ...draft }, terminal, tools.stop);
  });
}

export async function rollback(
  input: RollbackInput,
  terminal: Terminal,
  tools: ReleaseTools,
): Promise<void> {
  const notes = input.notes && (await readNotes(resolve(terminal.cwd, input.notes)));
  const desk = await openDesk(input, terminal, tools);
  const had = desk.had();
  const older = had.find(({ manifest }) => manifest.version === input.to);
  if (!older) {
    const versions = [...new Set(had.map(({ manifest }) => manifest.version))];
    throw new CommandError(
      `Players never had ${input.to} in ${input.channel}. ` +
        (versions.length > 0 ? `They had ${versions.join(', ')}.` : 'They had nothing yet.'),
    );
  }
  const live = desk.published()?.manifest;
  const { version, sha256, min_supported } = older.manifest;
  // The same file under another version is another release: one of the two versions was a mistake.
  if (live?.sha256 === sha256 && live.version === version) {
    throw new CommandError(
      `${input.to} is what players have now. \`release-cli renew\` signs it once more.`,
    );
  }
  const formerKey = desk.releases.find(
    ({ manifest, keyId }) => manifest.sha256 === sha256 && !tools.keys.signing.has(keyId),
  )?.keyId;
  if (formerKey && !input.trustFormerKey) {
    throw new CommandError(
      `The build of ${version} is from before the release key was changed: it still takes updates ` +
        `that ${formerKey} signed. If somebody else may have that key, do not go back to it. Mend ` +
        'the build, and publish it as a new version. If nobody can have it, add --trust-former-key.',
    );
  }
  // Whatever cannot play now cannot play afterwards either, but for the build itself.
  const oldest = live ? higher(min_supported, oldestPlaying(live)) : min_supported;
  await releaseAgain(desk, older, input, terminal, tools, {
    required: input.required,
    minSupported: input.minSupported ?? (compareVersions(oldest, version) > 0 ? version : oldest),
    notes: notes || older.manifest.notes,
  });
}

/**
 * Signs what the players of a channel have once more: for another year, or as a required update.
 * The build stays the one they have, so it takes neither the file nor a new version.
 */
export async function renew(
  input: RenewInput,
  terminal: Terminal,
  tools: ReleaseTools,
): Promise<void> {
  const desk = await openDesk(input, terminal, tools);
  const live = desk.published();
  if (!live) {
    throw new CommandError(
      `Players have nothing in ${input.channel} yet. Start with \`release-cli publish\`.`,
    );
  }
  const { version, required, notes, min_supported: minSupported } = live.manifest;
  if (version !== input.version) {
    throw new CommandError(
      `Players have ${version} in ${input.channel} now, and not ${input.version}, as the console ` +
        'says. Look at its Releases page before you sign anything.',
    );
  }
  const change = { required: required || input.required, notes, minSupported };
  await releaseAgain(desk, live, input, terminal, tools, change);
}

/** Releases a build again that was released before. It is in the bucket, or the person has it. */
async function releaseAgain(
  desk: Desk,
  { manifest, objectKey }: OurRelease,
  { build }: { build?: string | undefined },
  terminal: Terminal,
  tools: ReleaseTools,
  change: Pick<Draft, 'required' | 'notes' | 'minSupported'>,
): Promise<void> {
  const { version, size, sha256 } = manifest;
  const file = build && resolve(terminal.cwd, build);
  if (file) {
    const own = await checkBuild(file, manifest.platform);
    if (own.size !== size || (await hashOf(file, size, terminal, tools.stop)) !== sha256) {
      throw new CommandError(`${file} is not the build of ${version} that players had.`);
    }
  } else if (desk.spoilt(objectKey)) {
    throw new CommandError(
      `The bucket has another file in place of the build of ${version}. Send your own copy of it ` +
        'with --build, and replace the key that writes to the bucket: somebody else may have it.',
    );
  } else if ((await inBucket(desk.storage.sizeOf(objectKey))) !== size) {
    throw new CommandError(
      `The bucket no longer has the build of ${version}. Send your own copy of it with --build. If ` +
        'there is none, the game has to be built again, with a new version.',
    );
  }
  await desk.release(
    { ...targetOf(manifest), version, size, sha256, ...change },
    objectKey,
    file
      ? () => send(desk.storage, objectKey, { file, size, sha256 }, terminal, tools.stop)
      : undefined,
  );
}

/** Sends a build to the bucket, in place of whatever is under its key. */
async function send(
  storage: ObjectStorage,
  objectKey: string,
  { file, size, sha256 }: { file: string; size: number; sha256: string },
  terminal: Terminal,
  stop: AbortSignal | undefined,
): Promise<void> {
  terminal.say(`Uploading ${inWords(size)}`);
  await inBucket(
    storage.putLargeFile(objectKey, file, {
      sha256,
      contentType: 'application/octet-stream',
      onProgress: percent(size, terminal),
      ...(stop ? { signal: stop } : {}),
    }),
  );
  terminal.say('\n');
}

const higher = (a: string, b: string): string => (compareVersions(a, b) < 0 ? b : a);

/** A manifest that one of our own keys signed. */
interface OurManifest {
  manifest: ReleaseManifest;
  keyId: string;
}

/** One that the console lists, with what it says of it. */
interface OurRelease
  extends OurManifest, Pick<ListedRelease, 'objectKey' | 'failure' | 'publishedAt'> {}

/** All it takes to release something: the key, the bucket and the console. */
interface Desk {
  storage: ObjectStorage;
  /** Every release of the game on the platform that the console lists, the newest first. */
  releases: OurRelease[];
  /** What players of the channel have now and had before, as the console says. */
  had(): OurRelease[];
  published(): OurRelease | undefined;
  /** The bucket has a file under this key that was found to be another one, and nobody mended it. */
  spoilt(objectKey: string): boolean;
  /** Signs the next manifest of the channel, runs `before`, and registers the release. */
  release(draft: Draft, objectKey: string, before?: () => Promise<void>): Promise<void>;
}

/** What there is to know before something is signed. */
interface Known {
  /** As the console lists them, of every channel. */
  releases: OurRelease[];
  /** What our keys signed for the channel, the highest number first. */
  signed: (OurManifest & { listed: boolean })[];
}

async function openDesk(
  target: ReleaseTarget & { key: string },
  terminal: Terminal,
  tools: ReleaseTools,
): Promise<Desk> {
  const env = settings(tools.env);
  const storage = buildsStorage({
    ...env,
    APP_ENV: env.LOCAL_STORAGE_DIR ? 'development' : 'production',
  });
  if (!storage) throw new CommandError('There is no builds bucket to upload to.');
  const openKey = () => openReleaseKey(resolve(terminal.cwd, target.key), terminal, tools.keys);
  let key: SigningKey | null = await openKey();
  const console = releaseConsole({
    origin: env.PUBLIC_ORIGIN,
    terminal,
    pause: tools.pause,
    stop: tools.stop,
  });
  const look = async (kid: string): Promise<Known> => {
    const releases = await readReleases(console, target, kid, tools.keys);
    const listed = releases.filter(({ manifest }) => manifest.channel === target.channel);
    const stored = await readStored(storage, target, listed, tools.keys, terminal);
    const signed = [
      ...stored.map((one) => ({ ...one, listed: false })),
      ...listed.map((one) => ({ ...one, listed: true })),
    ];
    checkNumbers(signed.map(({ manifest }) => manifest.manifest_seq));
    return { releases, signed };
  };
  let known = await look(key.kid);
  const had = () =>
    known.releases.filter(
      ({ manifest, publishedAt }) => publishedAt && manifest.channel === target.channel,
    );

  /** Signs once. The key is not kept while a build uploads; another signature asks for it again. */
  const sign = async (draft: Draft): Promise<SignedManifest> => {
    const bytes = written(draft, (known.signed[0]?.manifest.manifest_seq ?? 0) + 1, tools.clock());
    terminal.say(restate(bytes, had()[0], known.signed));
    const typed = await terminal.ask('Type the version that players should get, to sign this: ');
    if (typed.trim() !== draft.version) {
      throw new CommandError(`That is not ${draft.version}. Nothing was signed, and nothing sent.`);
    }
    const signed = signManifest(bytes, key ?? (await openKey()));
    key = null;
    return signed;
  };

  return {
    storage,
    releases: known.releases,
    had,
    published: () => had()[0],
    // The newest release that names the file: one from before keeps its failure, and since then
    // somebody has sent the right one.
    spoilt: (objectKey) =>
      known.releases.find((release) => release.objectKey === objectKey)?.failure === 'different',
    async release(draft, objectKey, before) {
      let signed = await sign(draft);
      await before?.();
      for (;;) {
        const verdict = verifyManifest(signed, tools.keys.signing);
        if (!verdict.ok) throw new Error(`the manifest just signed is ${verdict.reason}`);
        const { manifest } = verdict;
        await inBucket(
          storage.put(manifestObjectKey(manifest, signed), Buffer.from(JSON.stringify(signed)), {
            contentType: 'application/json',
          }),
        );
        if (await console.register({ signed, objectKey })) {
          terminal.out(`${described(manifest)}  Signed with       ${signed.key_id}\n`);
          terminal.say(
            '\nRegistered. The stored file is checked next, which takes a few minutes. Players ' +
              `see nothing until you publish it at ${env.PUBLIC_ORIGIN}/console/releases.\n`,
          );
          return;
        }
        terminal.say(
          'Another release came first, so this one is signed again with a new number.\n',
        );
        known = await look(signed.key_id);
        signed = await sign(draft);
      }
    },
  };
}

function settings(env: Record<string, string | undefined>): ReleaseToolEnvironment {
  try {
    return loadEnvironment(releaseToolEnvironmentSchema, env);
  } catch (error) {
    if (!(error instanceof EnvironmentError)) throw error;
    throw new CommandError(
      `${error.message}\ndocs/secrets.md says what to set, under Game builds.`,
    );
  }
}

/** Opens the release key. Only a key that the games know is any use. */
async function openReleaseKey(
  file: string,
  terminal: Terminal,
  keys: ReleaseKeys,
): Promise<SigningKey> {
  const { purpose, kid, privateKey } = await openKeyFile(
    file,
    await terminal.askHidden('Passphrase: '),
  );
  if (purpose !== 'release') {
    throw new CommandError(`${kid} is a licence key. Releases are signed with the release key.`);
  }
  if (!keys.signing.has(kid)) {
    throw new CommandError(
      keys.known.has(kid)
        ? `${kid} is a former key. Sign with the current one.`
        : `${kid} is not in packages/config/signing-keys.json, so no game would take this release.`,
    );
  }
  return new SigningKey(kid, privateKey);
}

/**
 * The releases there are, as the console lists them. The next sequence, and the hash of a build to go
 * back to, come from what our own keys signed, never from the console's word for it: whoever takes
 * over the server must not get anything signed that would harm the players.
 */
async function readReleases(
  console: ReleaseConsole,
  target: ReleaseTarget,
  kid: string,
  keys: ReleaseKeys,
): Promise<OurRelease[]> {
  const listing = await console.list(target.game, target.platform);
  if (!listing.keyIds.includes(kid)) {
    throw new CommandError(
      `The console does not know ${kid} yet. Deploy the version of the site that lists it first.`,
    );
  }
  return listing.releases
    .map((release) => ours(release, target, keys))
    .sort((a, b) => b.manifest.manifest_seq - a.manifest.manifest_seq);
}

function ours(release: ListedRelease, target: ReleaseTarget, keys: ReleaseKeys): OurRelease {
  const verdict = verifyManifest(release.signed, keys.known);
  if (
    !verdict.ok ||
    verdict.manifest.game !== target.game ||
    verdict.manifest.platform !== target.platform ||
    verdict.manifest.channel !== release.channel ||
    !isBuildObjectKey(verdict.manifest, release.objectKey)
  ) {
    throw new CommandError(
      `The console lists ${release.version} (${release.channel}, number ${release.manifestSeq}), ` +
        'which none of our release keys signed as it stands. Pull the newest version of the ' +
        'repository. If it says so again, stop here and look at the audit log.',
    );
  }
  const { objectKey, failure, publishedAt, signed } = release;
  return { manifest: verdict.manifest, keyId: signed.key_id, objectKey, failure, publishedAt };
}

/** Larger than any manifest in base64, with its signature. */
const MANIFEST_BYTES = 131_072;

/**
 * The manifests of a channel that the bucket has and the console does not list, the highest number
 * first. Each one is stored there before it is registered, and players may have seen it: a console
 * whose database was restored from a backup has forgotten the last ones. A file that none of our keys
 * signed counts for nothing, or whoever writes to the bucket could use the numbers up.
 */
async function readStored(
  storage: ObjectStorage,
  { game, platform, channel }: ReleaseTarget,
  [newest]: readonly OurRelease[],
  keys: ReleaseKeys,
  terminal: Terminal,
): Promise<OurManifest[]> {
  const folder = `manifests/${game}/${platform}/${channel}/`;
  const after = newest?.manifest.manifest_seq ?? 0;
  const found: OurManifest[] = [];
  let foreign = 0;
  for (const { key, size } of await inBucket(storage.list(folder))) {
    const [, number] = /^(\d{1,16})-[0-9a-f]{12}\.json$/.exec(key.slice(folder.length)) ?? [];
    if (number === undefined || Number(number) <= after) continue;
    const signed =
      size > MANIFEST_BYTES ? null : parseJson((await inBucket(storage.get(key))).toString('utf8'));
    const verdict = verifyManifest(signed, keys.known);
    if (verdict.ok && manifestObjectKey(verdict.manifest, signed as SignedManifest) === key) {
      found.push({ manifest: verdict.manifest, keyId: (signed as SignedManifest).key_id });
    } else {
      foreign += 1;
    }
  }
  if (foreign > 0) {
    terminal.say(
      `The bucket has ${foreign === 1 ? 'a manifest' : `${foreign} manifests`} for this channel that ` +
        'none of our release keys signed. It counts for nothing here, but somebody else may have the ' +
        'key that writes to the bucket: replace it.\n',
    );
  }
  return found.sort((a, b) => b.manifest.manifest_seq - a.manifest.manifest_seq);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Each release takes the next number, so there is never a gap like this. */
const GAP = 1000;
/** The console lists at most so many of a channel, the newest. */
const LISTED = 100;

/**
 * Stops at a number that no release of ours can have. A game takes no lower one afterwards, so
 * signing the next one after it would be the end of all updates. Our former keys count here, and one
 * of those may be in other hands. `numbers` begins with the highest.
 */
function checkNumbers(numbers: readonly number[]): void {
  const whole = numbers.length < LISTED ? [...numbers, 0] : numbers;
  for (const [i, before] of whole.slice(1).entries()) {
    const number = whole[i] ?? 0;
    if (number - before <= GAP) continue;
    throw new CommandError(
      `A release has number ${number}, and the one before it number ${before}. No release of ours ` +
        'has such a number. Stop here, and look at the audit log and the bucket: somebody else may ' +
        'have a release key.',
    );
  }
}

/**
 * What is about to be signed, how it differs from what players have, and what our keys signed last.
 * What players have is the console's word, so whatever speaks against it is said here as well.
 */
function restate(bytes: Buffer, live: OurRelease | undefined, signed: Known['signed']): string {
  const next = JSON.parse(bytes.toString('utf8')) as ReleaseManifest;
  const lines = ['\nThis is about to be signed.', described(next, live?.manifest)];
  const name = ({ version, manifest_seq, issued_at }: ReleaseManifest) =>
    `${version}, number ${manifest_seq}, signed on ${issued_at.slice(0, 10)}`;
  lines.push(
    live
      ? `Players have ${name(live.manifest)}. That is what the console says.`
      : 'Players have nothing in this channel yet. That is what the console says.',
  );
  const [last] = signed;
  if (last && last.manifest.manifest_seq !== live?.manifest.manifest_seq) {
    lines.push(`The last one that our keys signed is ${name(last.manifest)}.`);
  }
  if (last?.listed === false) {
    lines.push(
      'The console does not know that one. Either it was never registered, or the console has lost ' +
        'it: see "Restoring a backup" in docs/db.md.',
    );
  }
  const newest = signed.reduce<OurManifest | null>(
    (best, one) =>
      best && compareVersions(best.manifest.version, one.manifest.version) >= 0 ? best : one,
    null,
  );
  if (newest && compareVersions(next.version, newest.manifest.version) < 0) {
    lines.push(
      `It is an OLDER version than ${name(newest.manifest)}.` +
        (next.required ? ' Whoever has that one cannot play until they have gone back.' : ''),
    );
  }
  return `${lines.join('\n')}\n`;
}

function targetOf({ game, platform, channel }: ReleaseTarget): ReleaseTarget {
  return { game, platform, channel };
}

/** The bytes of the manifest, or what is wrong with it. */
function written(draft: Draft, manifestSeq: number, now: Date): Buffer {
  try {
    return buildManifest({
      ...draft,
      manifestSeq,
      issuedAt: now,
      expiresAt: new Date(now.getTime() + MANIFEST_VALID_DAYS * 86_400_000),
    });
  } catch (error) {
    if (error instanceof ManifestError) throw new CommandError(`${error.message}.`);
    throw error;
  }
}

async function checkBuild(
  file: string,
  platform: Platform,
): Promise<{ size: number; type: string }> {
  const found = await stat(file).catch(() => null);
  if (!found?.isFile()) throw new CommandError(`Cannot read ${file}.`);
  if (found.size === 0) throw new CommandError(`${file} is empty.`);
  const type = buildType(platform, file);
  if (!type) {
    const types = buildTypes(platform).map((known) => `.${known}`);
    throw new CommandError(`A build for ${platform} is one file: ${types.join(', ')}.`);
  }
  return { size: found.size, type };
}

/** What is new, in plain text. */
async function readNotes(file: string): Promise<string> {
  const bytes = await readFile(file).catch(() => {
    throw new CommandError(`Cannot read ${file}.`);
  });
  let notes: string;
  try {
    notes = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim();
  } catch {
    throw new CommandError(`${file} is not a plain text file (UTF-8).`);
  }
  if (!notes) throw new CommandError(`${file} is empty. Players read it before they update.`);
  return notes;
}

async function hashOf(
  file: string,
  size: number,
  terminal: Terminal,
  stop: AbortSignal | undefined,
): Promise<string> {
  terminal.say(`Reading ${basename(file)} (${inWords(size)})`);
  const progress = percent(size, terminal);
  const hash = createHash('sha256');
  let read = 0;
  for await (const chunk of createReadStream(file, { highWaterMark: 1024 * 1024 })) {
    stop?.throwIfAborted();
    const bytes = chunk as Buffer;
    hash.update(bytes);
    read += bytes.length;
    progress(read);
  }
  terminal.say('\n');
  return hash.digest('hex');
}

/** What the bucket answers. Its refusals are for the person at the keyboard to put right. */
async function inBucket<Result>(work: Promise<Result>): Promise<Result> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof FileChangedError) throw new CommandError(error.message);
    const { name, message } = error instanceof Error ? error : new Error(String(error));
    throw new CommandError(
      `\nThe builds bucket did not do it: ${name === 'Error' ? message : `${name}, ${message}`}. ` +
        'Check the connection and the BUILDS_ settings, and run the command again: a build that ' +
        'arrived is not sent twice.',
    );
  }
}

/** A manifest in lines, each with what players have now where that is something else. */
function described(manifest: ReleaseManifest, live?: ReleaseManifest): string {
  const { game, version, platform, channel } = manifest;
  const line = (name: string, say: (one: ReleaseManifest) => string): string => {
    const [now, before] = [say(manifest), live && say(live)];
    const change = before === undefined || before === now ? '' : ` (now ${before})`;
    return `  ${name.padEnd(16)}  ${now}${change}\n`;
  };
  return [
    `${game} ${version} for ${platform}, ${channel}\n`,
    line('Number', ({ manifest_seq }) => String(manifest_seq)),
    line('SHA-256', ({ sha256 }) => sha256),
    line('Size', ({ size }) => inWords(size)),
    line('Oldest supported', oldestPlaying),
    line('Update now', ({ required }) => (required ? 'yes, everyone' : 'no, when they like')),
    line('Good until', ({ expires_at }) => expires_at.slice(0, 10)),
  ].join('');
}

const inWords = (bytes: number): string =>
  bytes < 1e9 ? `${(bytes / 1e6).toFixed(1)} MB` : `${(bytes / 1e9).toFixed(1)} GB`;

/** Says how far it has come, in tens of a percent. */
function percent(size: number, terminal: Terminal): (bytes: number) => void {
  let shown = 0;
  return (bytes) => {
    while (shown + 10 <= (bytes / size) * 100) {
      shown += 10;
      terminal.say(` ${shown}%`);
    }
  };
}
