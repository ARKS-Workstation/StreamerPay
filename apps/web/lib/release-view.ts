import { MANIFEST_RENEW_DAYS } from '@sp/config';
import {
  mayFollow,
  type BuildFailure,
  type ConsoleRelease,
  type EarlierRelease,
  type KnownBuild,
  type ReleaseChannel,
  type ReleasePlatform,
} from '@sp/db';
import {
  checkStoredManifest,
  compareVersions,
  oldestPlaying,
  type ReleaseKeys,
  type ReleaseProblem,
} from '@sp/domain/game';
import { formatDate, type DateContext } from '@sp/ui/format';

/**
 * What the console's releases page says about a release (plan 8.4, 14.2): where it stands, what is
 * wrong with it, and what publishing it does to the players.
 */

/** Why a release is not published. */
export type ReleaseRefusal =
  | ReleaseProblem
  | BuildFailure
  /** Nobody has read its file yet. */
  | 'unchecked'
  | 'superseded'
  | 'version_taken'
  | 'mended'
  | 'replaces_another';

const REFUSED: Readonly<Record<Exclude<ReleaseRefusal, 'mended'>, string>> = {
  expired: 'Its manifest has expired. Sign it again.',
  former_key: 'It was signed with a former key. Sign it again with the current one.',
  not_ours:
    'None of our release keys signed this as it stands. Leave it, and look at the audit log.',
  missing:
    'Its file is not in the bucket. Run the command again with your own copy of the build. renew and rollback take it with --build.',
  different:
    'The bucket has another file than the one that was signed. Run the command again with your own copy of the build (renew and rollback take it with --build), and replace the key that writes to the bucket.',
  unchecked: 'Its file is being checked. That takes a few minutes.',
  superseded: 'Players have a later release.',
  version_taken: 'Players have another build with this version. Give this one a new version.',
  replaces_another:
    'Players got another release while this page was open. See what they have now, then publish.',
};

/** Why a release is not published, for the page and for whoever asks the route. */
export const refusalWords = (
  reason: ReleaseRefusal,
  { version, mendedBy }: Pick<ConsoleRelease, 'version' | 'mendedBy'>,
): string =>
  reason === 'mended'
    ? `A later build of ${version} is registered, number ${mendedBy}. That one takes its place.`
    : REFUSED[reason];

/** The day a manifest ends, and whether that is far off, near or past. */
export interface Ends {
  day: string;
  state: 'fine' | 'soon' | 'over';
}

/** What a founder reads before they publish a release. */
export interface PublishOffer {
  /** The release that players have now, by its ID; null before the first. */
  replaces: string | null;
  title: string;
  /** What happens to the players, a sentence each. */
  says: string[];
  confirm: string;
  /** What is new, as the players read it. */
  notes: string;
  size: string;
  /** The oldest version that may go on playing. */
  oldest: string;
  number: number;
  sha256: string;
}

interface Shown {
  id: string;
  slug: string;
  title: string;
  version: string;
  required: boolean;
  /** "Windows, stable". */
  target: string;
  /** Null when its manifest cannot be believed. */
  ends: Ends | null;
}

/** A release as it was registered, and what has become of it. */
export interface ReleaseRow extends Shown {
  number: number;
  registered: string;
  file: 'unchecked' | 'checked' | BuildFailure;
  /** Players have it, had it, never will, or could. */
  state: 'live' | 'replaced' | 'passed' | 'waiting';
  /** When it was published. */
  published: string | null;
  /** What stands in the way of publishing it, while it waits, and the same in words. */
  refused: ReleaseRefusal | null;
  why: string | null;
  offer: PublishOffer | null;
}

/** What the players of a channel have now. */
export interface LiveRow extends Shown {
  platform: ReleasePlatform;
  channel: ReleaseChannel;
  since: string;
  /** What a founder has to do about it. */
  warning: string | null;
  /** The versions they had before, the last one first. */
  earlier: { version: string; formerKey: boolean }[];
}

export interface ReleaseReader {
  keys: ReleaseKeys;
  now: Date;
  dates: DateContext;
}

const SYSTEM: Record<ReleasePlatform, string> = { windows: 'Windows', macos: 'macOS' };

const DAY_MS = 86_400_000;

const dayOf = (date: Date, { now, dates }: ReleaseReader): string =>
  formatDate(date, { ...dates, now });

function endOf(expiresAt: Date, reader: ReleaseReader): Ends {
  const left = expiresAt.getTime() - reader.now.getTime();
  return {
    day: dayOf(expiresAt, reader),
    state: left <= 0 ? 'over' : left <= MANIFEST_RENEW_DAYS * DAY_MS ? 'soon' : 'fine',
  };
}

function shown(release: ConsoleRelease, reader: ReleaseReader) {
  const { manifest, problem } = checkStoredManifest(release, reader.keys, reader.now);
  const { id, game, title, version, required, platform, channel } = release;
  const ends = manifest && endOf(new Date(manifest.expires_at), reader);
  const row: Shown = {
    id,
    slug: game,
    title,
    version,
    required,
    target: `${SYSTEM[platform]}, ${channel}`,
    ends,
  };
  return { row, manifest, problem };
}

/** Where a release stands: published ones by the last of them, the others by their number. */
function stateOf({ id, live, manifestSeq, publishedAt }: ConsoleRelease): ReleaseRow['state'] {
  if (publishedAt) return live?.id === id ? 'live' : 'replaced';
  return live && live.manifestSeq > manifestSeq ? 'passed' : 'waiting';
}

/** What stands in the way of a release that nobody has published. */
function refusalOf(
  { verifiedAt, failure, versionTaken, mendedBy }: ConsoleRelease,
  problem: ReleaseProblem | null,
): ReleaseRefusal | null {
  // Nobody has to put anything right in a build that another one takes the place of.
  if (mendedBy !== null && problem !== 'not_ours') return 'mended';
  if (problem) return problem;
  if (!verifiedAt) return failure ?? 'unchecked';
  return versionTaken ? 'version_taken' : null;
}

/** What the last look at its file found. */
function fileOf({ verifiedAt, failure, fileProblem }: ConsoleRelease): ReleaseRow['file'] {
  if (fileProblem) return fileProblem === 'changed' ? 'unchecked' : fileProblem;
  return verifiedAt ? 'checked' : (failure ?? 'unchecked');
}

export function releaseRow(release: ConsoleRelease, reader: ReleaseReader): ReleaseRow {
  const { row, manifest, problem } = shown(release, reader);
  const { live, manifestSeq, publishedAt, registeredAt } = release;
  const state = stateOf(release);
  const refused = state === 'waiting' ? refusalOf(release, problem) : null;
  return {
    ...row,
    number: manifestSeq,
    registered: dayOf(registeredAt, reader),
    file: fileOf(release),
    state,
    published: publishedAt && dayOf(publishedAt, reader),
    refused,
    why: refused && refusalWords(refused, release),
    offer:
      state === 'waiting' && !refused && manifest && row.ends
        ? {
            replaces: live?.id ?? null,
            ...restatement(release, manifest.min_supported, row.ends.day),
            notes: manifest.notes,
            size: sizeOf(manifest.size, reader.dates.locale),
            oldest: oldestPlaying(manifest),
            number: manifestSeq,
            sha256: manifest.sha256,
          }
        : null,
  };
}

export function liveRow(
  release: ConsoleRelease & { earlier: readonly EarlierRelease[] },
  reader: ReleaseReader,
): LiveRow {
  const { row, problem } = shown(release, reader);
  const { platform, channel, publishedAt, registeredAt, earlier } = release;
  return {
    ...row,
    platform,
    channel,
    since: dayOf(publishedAt ?? registeredAt, reader),
    warning: fileWarning(release) ?? warningOf(problem, row.ends),
    earlier: earlier.map(({ version, keyIds }) => ({
      version,
      formerKey: keyIds.some((kid) => !reader.keys.signing.has(kid)),
    })),
  };
}

/** What has become of the file that players have, if it is not the one that was checked any more. */
function fileWarning({ fileProblem, fileVersion }: ConsoleRelease): string | null {
  if (!fileProblem) return null;
  if (fileProblem === 'changed') {
    return fileVersion
      ? 'Somebody has written to its file in the bucket. Players still get the one that was checked.'
      : 'Somebody has written to its file in the bucket. Nobody can download it until it is checked again, which takes a few minutes.';
  }
  const found = {
    missing: 'Its file is gone from the bucket.',
    different: 'The bucket has another file in its place.',
  }[fileProblem];
  const now = fileVersion
    ? 'Players still get the one that was checked.'
    : 'Nobody can download it.';
  return `${found} ${now} Send your own copy with release-cli publish and this version, and replace the key that writes to the bucket.`;
}

/** Why what players have should be signed again. */
function warningOf(problem: ReleaseProblem | null, ends: Ends | null): string | null {
  if (problem === 'not_ours') return REFUSED.not_ours;
  if (problem === 'former_key') return 'A former key signed it, which newer builds do not know.';
  if (problem === 'expired') return 'Games refuse it now, so nobody is offered this build.';
  return ends?.state === 'soon' ? 'After that day nobody is offered this build.' : null;
}

/** Who follows a channel (plan 8.2). */
const WHO: Record<ReleaseChannel, string> = {
  stable: 'Everyone who has',
  playtest: 'Everyone in the playtest of',
  early: 'Everyone who gets early builds of',
};
const LICENCES = ['purchase', 'creator', 'playtest', 'review'] as const;

/** What publishing this release does, and the button that does it. */
function restatement(
  { title, version, required, platform, channel, live, sameFile }: ConsoleRelease,
  minSupported: string,
  ends: string,
): Pick<PublishOffer, 'title' | 'says' | 'confirm'> {
  const who = `${WHO[channel]} ${title} on ${SYSTEM[platform]}`;
  const order = live ? compareVersions(version, live.version) : null;
  const words = {
    title: `Publish ${title} ${version}?`,
    says: [`${who} gets this build, the first one there.`],
    confirm: required ? `Publish and require ${version}` : `Publish ${version}`,
  };
  if (live && order !== null && order > 0) {
    words.says = [`${who} is offered this build in place of ${live.version}.`];
  } else if (live && order !== null && order < 0) {
    words.title = `Go back to ${title} ${version}?`;
    words.says = [`${who} is asked to go back to this build from ${live.version}.`];
    words.confirm = `Go back to ${version}`;
  } else if (live) {
    const change = required === live.required ? null : required ? 'more' : 'less';
    words.title = {
      more: `Make ${title} ${version} required?`,
      less: `Stop requiring ${title} ${version}?`,
      same: `Renew ${title} ${version}?`,
    }[change ?? 'same'];
    words.says = [`${who} is offered this build already. It can then be offered until ${ends}.`];
    words.confirm = { more: 'Make it required', less: 'Stop requiring it', same: 'Renew it' }[
      change ?? 'same'
    ];
  }
  if (required) {
    words.says.push(
      'It is required: whoever has another version must download it before they play on.',
    );
  } else if (live?.required) {
    words.says.push(
      order === 0
        ? `It is no longer required: whoever has ${minSupported} or a later version can play on with it.`
        : `It is not required, as ${live.version} is now: whoever has ${minSupported} or a later version can play on with it.`,
    );
  } else if (live && compareVersions(minSupported, live.minSupported) < 0) {
    words.says.push(
      `It lets versions from ${minSupported} on play again. Now the oldest is ${live.minSupported}.`,
    );
  }
  if (sameFile) words.says.push(knownAs(sameFile, { title, platform, version }, required));
  if (!LICENCES.some((kind) => mayFollow(kind, channel))) {
    words.says.push('Nobody can get this channel yet, so it reaches no player.');
  }
  return words;
}

/** That players know this very file as something else: then one of the two names is wrong. */
function knownAs(known: KnownBuild, own: KnownBuild, required: boolean): string {
  if (known.title !== own.title || known.platform !== own.platform) {
    const { title, version, platform } = known;
    return `Players have this very file already, as ${title} ${version} for ${SYSTEM[platform]}. Look whether it is the right one.`;
  }
  const then = required ? 'nobody who installs it can play' : 'it asks for this update for ever';
  return `Players have this very file already, as ${known.version}. If the build still calls itself that, ${then}.`;
}

const sizeOf = (bytes: number, locale: string): string => {
  const [value, unit] = bytes < 1e9 ? [bytes / 1e6, 'MB'] : [bytes / 1e9, 'GB'];
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(value)} ${unit}`;
};
