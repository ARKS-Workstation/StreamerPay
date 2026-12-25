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
  /** As the release before it has it, if not given. */
  minSupported?: string | undefined;
  required: boolean;
  /** Sends the file even if the bucket has it. */
  uploadAgain: boolean;
}

export interface RollbackInput extends ReleaseTarget {
  /** The version to go back to. */
  to: string;
  key: string;
  /** The older release's own notes, if not given. */
  notes?: string | undefined;
  required: boolean;
}

export interface RenewInput extends ReleaseTarget {
  key: string;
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
  const current = desk.published();
  if (!input.minSupported && current) draft.minSupported = current.manifest.min_supported;
  if (current && compareVersions(input.version, current.manifest.version) < 0) {
    throw new CommandError(
      `Players already have ${current.manifest.version}. Give this build a higher version, or go ` +
        'back to an older one with `release-cli rollback`.',
    );
  }

  terminal.say(`Reading ${basename(build)} (${inWords(size)})`);
  draft.sha256 = await hashOf(build, percent(size, terminal), tools.stop);
  terminal.say('\n');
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

  const objectKey = buildObjectKey(draft, type);
  // What is in the bucket under this name has been read, and is another file.
  const spoilt = desk.releases.some(
    (release) => release.objectKey === objectKey && release.failure === 'different',
  );
  await desk.release(draft, objectKey, async () => {
    if (spoilt) terminal.say('The bucket has a wrong file for this build, so it is replaced.\n');
    else if (!input.uploadAgain && (await inBucket(desk.storage.sizeOf(objectKey))) === size) {
      terminal.say('The bucket has this build already. --upload-again sends it once more.\n');
      return;
    }
    terminal.say(`Uploading ${inWords(size)}`);
    await inBucket(
      desk.storage.putLargeFile(objectKey, build, {
        sha256: draft.sha256,
        contentType: 'application/octet-stream',
        onProgress: percent(size, terminal),
        ...(tools.stop ? { signal: tools.stop } : {}),
      }),
    );
    terminal.say('\n');
  });
}

export async function rollback(
  input: RollbackInput,
  terminal: Terminal,
  tools: ReleaseTools,
): Promise<void> {
  const notes = input.notes && (await readNotes(resolve(terminal.cwd, input.notes)));
  const desk = await openDesk(input, terminal, tools);
  const had = desk.releases.filter(
    ({ manifest, publishedAt }) => publishedAt && manifest.channel === input.channel,
  );
  const older = had.find(({ manifest }) => manifest.version === input.to);
  if (!older) {
    const versions = [...new Set(had.map(({ manifest }) => manifest.version))];
    throw new CommandError(
      `Players never had ${input.to} in ${input.channel}. ` +
        (versions.length > 0 ? `They had ${versions.join(', ')}.` : 'They had nothing yet.'),
    );
  }
  if (desk.published()?.manifest.sha256 === older.manifest.sha256) {
    throw new CommandError(
      `${input.to} is what players have now. \`release-cli renew\` signs it once more.`,
    );
  }
  await releaseAgain(desk, older, {
    required: input.required,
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
  const current = desk.published();
  if (!current) {
    throw new CommandError(
      `Players have nothing in ${input.channel} yet. Start with \`release-cli publish\`.`,
    );
  }
  const { required, notes } = current.manifest;
  await releaseAgain(desk, current, { required: required || input.required, notes });
}

/** Releases a build that is in the bucket already. */
async function releaseAgain(
  desk: Desk,
  { manifest, objectKey }: OurRelease,
  change: Pick<Draft, 'required' | 'notes'>,
): Promise<void> {
  if ((await inBucket(desk.storage.sizeOf(objectKey))) !== manifest.size) {
    throw new CommandError(
      `The bucket no longer has the build of ${manifest.version}. Publish it again from your own ` +
        'copy, with a new version.',
    );
  }
  await desk.release(
    {
      ...targetOf(manifest),
      version: manifest.version,
      minSupported: manifest.min_supported,
      size: manifest.size,
      sha256: manifest.sha256,
      ...change,
    },
    objectKey,
  );
}

/** A release that one of our own keys signed. */
interface OurRelease extends Pick<ListedRelease, 'objectKey' | 'failure' | 'publishedAt'> {
  manifest: ReleaseManifest;
}

/** All it takes to release something: the key, the bucket and the console. */
interface Desk {
  storage: ObjectStorage;
  /** Every release of the game on the platform, the highest sequence first. */
  releases: OurRelease[];
  /** What players of the channel have now, if anything. */
  published(): OurRelease | undefined;
  /** Signs the next manifest of the channel, runs `before`, and registers the release. */
  release(draft: Draft, objectKey: string, before?: () => Promise<void>): Promise<void>;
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
  let releases = await readReleases(console, target, key.kid, tools.keys);
  const ofChannel = () => releases.filter(({ manifest }) => manifest.channel === target.channel);

  /** Signs once. The key is not kept while a build uploads; another signature asks for it again. */
  const sign = async (draft: Draft): Promise<SignedManifest> => {
    const [newest] = ofChannel();
    const bytes = written(draft, (newest?.manifest.manifest_seq ?? 0) + 1, tools.clock());
    const signed = signManifest(bytes, key ?? (await openKey()));
    key = null;
    return signed;
  };

  return {
    storage,
    releases,
    published: () => ofChannel().find(({ publishedAt }) => publishedAt),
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
          summary(manifest, signed, terminal);
          terminal.say(
            '\nRegistered. The stored file is checked next, which takes a few minutes. Players ' +
              `see nothing until you publish it at ${env.PUBLIC_ORIGIN}/console/releases.\n`,
          );
          return;
        }
        terminal.say(
          'Another release came first, so this one is signed again with a new number.\n',
        );
        releases = await readReleases(console, target, signed.key_id, tools.keys);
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
 * The releases there are. The next sequence, and the hash of a build to go back to, come from what
 * our own keys signed, never from the console's word for it: whoever takes over the server must not
 * get anything signed that would harm the players.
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
  const { objectKey, failure, publishedAt } = release;
  return { manifest: verdict.manifest, objectKey, failure, publishedAt };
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
  progress: (bytes: number) => void,
  stop: AbortSignal | undefined,
): Promise<string> {
  const hash = createHash('sha256');
  let read = 0;
  for await (const chunk of createReadStream(file, { highWaterMark: 1024 * 1024 })) {
    stop?.throwIfAborted();
    const bytes = chunk as Buffer;
    hash.update(bytes);
    read += bytes.length;
    progress(read);
  }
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

function summary(manifest: ReleaseManifest, signed: SignedManifest, terminal: Terminal): void {
  const { game, version, platform, channel } = manifest;
  terminal.out(`${game} ${version} for ${platform}, ${channel}\n`);
  terminal.out(`  Number            ${manifest.manifest_seq}\n`);
  terminal.out(`  SHA-256           ${manifest.sha256}\n`);
  terminal.out(`  Size              ${inWords(manifest.size)}\n`);
  terminal.out(`  Oldest supported  ${manifest.min_supported}\n`);
  terminal.out(
    `  Update now        ${manifest.required ? 'yes, everyone' : 'no, when they like'}\n`,
  );
  terminal.out(`  Good until        ${manifest.expires_at.slice(0, 10)}\n`);
  terminal.out(`  Signed with       ${signed.key_id}\n`);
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
