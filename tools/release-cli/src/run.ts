import { resolve } from 'node:path';
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';

import type { Channel, Platform } from '@sp/api-contract';

import {
  checkKeyFolder,
  CommandError,
  generateKeys,
  licenceSecret,
  openKeyFile,
  passphraseProblem,
  type NewKeySlot,
} from './keys';
import { publish, releaseTools, renew, rollback, type ReleaseTools } from './publish';
import type { Terminal } from './terminal';

const USAGE = `Usage: pnpm release-cli <command>

  keys generate --out <new folder> --slot current|next
      Makes one release key and one licence key, encrypted, outside the repository.
  keys check --key <file>
      Opens a copy with its passphrase, proves that it signs, and shows its ID.
  keys licence-secret --key <file>
      Prints the licence key as the LICENCE_SIGNING_KEY setting. Send it to the clipboard.

  publish --game <game> --platform windows|macos --channel stable|playtest|early
      --version <x.y.z> --build <file> --notes <text file> --key <release key file>
      [--min-supported <x.y.z>] [--required] [--upload-again] [--same-file]
      Uploads a build, signs its manifest here, and registers the release in the console.
      Without --min-supported, whoever cannot play now cannot play after it either.
      With --same-file, players may have this very file already, under another version.
  renew --game <game> --platform windows|macos --channel stable|playtest|early
      --version <x.y.z> --key <release key file> [--required] [--build <file>]
      Signs a new manifest for the build that players have now, for another year.
      With --required, a game with an older version asks its player to update now.
  rollback --game <game> --platform windows|macos --channel stable|playtest|early
      --to <x.y.z> --key <release key file> [--notes <text file>] [--required]
      [--min-supported <x.y.z>] [--build <file>] [--trust-former-key]
      Signs a new manifest that gives players an older build again.
      With --required, a game asks its player to change now.
      With --trust-former-key, that build may be from before the release key was changed.

  With --build, renew and rollback send your own copy of the build to the bucket again.
  All three show what they are about to sign, and wait until you have typed the version.

docs/key-ceremony.md says when and how to use them.`;

/** Runs one command and returns the exit code: 0 done, 1 could not, 2 not understood. */
export async function run(
  argv: readonly string[],
  terminal: Terminal,
  tools: () => ReleaseTools = releaseTools,
): Promise<number> {
  const [group, verb, ...rest] = argv;
  let stop: AbortSignal | undefined;
  const opened = () => {
    const ready = tools();
    stop = ready.stop;
    return ready;
  };
  try {
    if (group === 'keys' && verb === 'generate') return await keysGenerate(rest, terminal);
    if (group === 'keys' && verb === 'check') return await keysCheck(rest, terminal);
    if (group === 'keys' && verb === 'licence-secret') return await keysSecret(rest, terminal);
    if (group === 'publish') return await publishBuild(argv.slice(1), terminal, opened);
    if (group === 'renew') return await signAgain(argv.slice(1), terminal, opened);
    if (group === 'rollback') return await rollBack(argv.slice(1), terminal, opened);
    throw new UsageError();
  } catch (error) {
    if (stop?.aborted) {
      terminal.say('\nStopped. Run the same command again to go on.\n');
      return 1;
    }
    if (error instanceof UsageError) {
      terminal.say(`${error.message ? `${error.message}\n\n` : ''}${USAGE}\n`);
      return 2;
    }
    if (error instanceof CommandError) {
      terminal.say(`${error.message}\n`);
      return 1;
    }
    throw error;
  }
}

class UsageError extends Error {}

/** Reads the options of a command: those it needs, those it can do without, and its switches. */
function options<Name extends string, Extra extends string = never, Flag extends string = never>(
  args: readonly string[],
  names: readonly Name[],
  more: { extra?: readonly Extra[]; flags?: readonly Flag[] } = {},
): Record<Name, string> & Partial<Record<Extra, string>> & Record<Flag, boolean> {
  const { extra = [], flags = [] } = more;
  const config: ParseArgsOptionsConfig = {};
  for (const name of [...names, ...extra]) config[name] = { type: 'string' };
  for (const name of flags) config[name] = { type: 'boolean', default: false };
  let values: Record<string, unknown>;
  try {
    ({ values } = parseArgs({ args: [...args], options: config }));
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : undefined);
  }
  for (const name of names) if (!values[name]) throw new UsageError(`--${name} is missing.`);
  for (const name of extra) if (values[name] === '') throw new UsageError(`--${name} is empty.`);
  return values as ReturnType<typeof options<Name, Extra, Flag>>;
}

const isSlot = (value: string): value is NewKeySlot => value === 'current' || value === 'next';

async function keysGenerate(args: readonly string[], terminal: Terminal): Promise<number> {
  const { out, slot } = options(args, ['out', 'slot']);
  if (!isSlot(slot)) throw new UsageError('--slot is current or next.');
  const dir = resolve(terminal.cwd, out);
  await checkKeyFolder(dir);
  const passphrase = await terminal.askHidden('New passphrase: ');
  const problem = passphraseProblem(passphrase);
  if (problem) throw new CommandError(problem);
  if ((await terminal.askHidden('The same passphrase again: ')) !== passphrase) {
    throw new CommandError('The two passphrases are not the same. Nothing was written.');
  }
  const made = await generateKeys({ dir, slot, passphrase });
  for (const key of made.keys) {
    terminal.out(`${key.purpose} key (${slot})\n`);
    terminal.out(`  ID           ${key.kid}\n`);
    terminal.out(`  Fingerprint  ${spaced(key.fingerprint)}\n`);
    terminal.out(`  File         ${key.file}\n`);
  }
  terminal.out(`Public keys    ${made.publicFile}\n`);
  terminal.say(
    '\nBoth files opened again and signed. Now make the second copy, and check each copy with ' +
      '`keys check`.\n',
  );
  return 0;
}

async function keysCheck(args: readonly string[], terminal: Terminal): Promise<number> {
  const { key } = options(args, ['key']);
  const opened = await openKeyFile(
    resolve(terminal.cwd, key),
    await terminal.askHidden('Passphrase: '),
  );
  terminal.out(`${opened.purpose} key\n`);
  terminal.out(`  ID           ${opened.kid}\n`);
  terminal.out(`  Fingerprint  ${spaced(opened.fingerprint)}\n`);
  terminal.say('This copy opens and signs.\n');
  return 0;
}

async function keysSecret(args: readonly string[], terminal: Terminal): Promise<number> {
  const { key } = options(args, ['key']);
  const opened = await openKeyFile(
    resolve(terminal.cwd, key),
    await terminal.askHidden('Passphrase: '),
  );
  // Only the value, with no line end, so that a pipe to the clipboard holds exactly the setting.
  terminal.out(licenceSecret(opened));
  terminal.say(`\nThis is the LICENCE_SIGNING_KEY setting of ${opened.kid}.\n`);
  return 0;
}

/** Which releases a command is about. */
const TARGET = ['game', 'platform', 'channel'] as const;

function targetOf(given: Record<(typeof TARGET)[number], string>): {
  game: string;
  platform: Platform;
  channel: Channel;
} {
  const { game, platform, channel } = given;
  if (platform !== 'windows' && platform !== 'macos') {
    throw new UsageError('--platform is windows or macos.');
  }
  if (channel !== 'stable' && channel !== 'playtest' && channel !== 'early') {
    throw new UsageError('--channel is stable, playtest or early.');
  }
  return { game, platform, channel };
}

async function publishBuild(
  args: readonly string[],
  terminal: Terminal,
  tools: () => ReleaseTools,
): Promise<number> {
  const given = options(args, [...TARGET, 'version', 'build', 'notes', 'key'], {
    extra: ['min-supported'],
    flags: ['required', 'upload-again', 'same-file'],
  });
  await publish(
    {
      ...targetOf(given),
      version: given.version,
      build: given.build,
      notes: given.notes,
      key: given.key,
      minSupported: given['min-supported'],
      required: given.required,
      uploadAgain: given['upload-again'],
      sameFile: given['same-file'],
    },
    terminal,
    tools(),
  );
  return 0;
}

async function signAgain(
  args: readonly string[],
  terminal: Terminal,
  tools: () => ReleaseTools,
): Promise<number> {
  const given = options(args, [...TARGET, 'version', 'key'], {
    extra: ['build'],
    flags: ['required'],
  });
  await renew(
    {
      ...targetOf(given),
      version: given.version,
      key: given.key,
      build: given.build,
      required: given.required,
    },
    terminal,
    tools(),
  );
  return 0;
}

async function rollBack(
  args: readonly string[],
  terminal: Terminal,
  tools: () => ReleaseTools,
): Promise<number> {
  const given = options(args, [...TARGET, 'to', 'key'], {
    extra: ['notes', 'min-supported', 'build'],
    flags: ['required', 'trust-former-key'],
  });
  await rollback(
    {
      ...targetOf(given),
      to: given.to,
      key: given.key,
      notes: given.notes,
      minSupported: given['min-supported'],
      build: given.build,
      required: given.required,
      trustFormerKey: given['trust-former-key'],
    },
    terminal,
    tools(),
  );
  return 0;
}

/** Groups of four, for reading aloud. */
const spaced = (hex: string): string => hex.replace(/(.{4})(?=.)/g, '$1 ');
