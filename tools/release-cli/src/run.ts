import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

import {
  checkKeyFolder,
  CommandError,
  generateKeys,
  licenceSecret,
  openKeyFile,
  passphraseProblem,
  type NewKeySlot,
} from './keys';
import type { Terminal } from './terminal';

const USAGE = `Usage: pnpm release-cli <command>

  keys generate --out <new folder> --slot current|next
      Makes one release key and one licence key, encrypted, outside the repository.
  keys check --key <file>
      Opens a copy with its passphrase, proves that it signs, and shows its ID.
  keys licence-secret --key <file>
      Prints the licence key as the LICENCE_SIGNING_KEY setting. Send it to the clipboard.

docs/key-ceremony.md says when and how to use them.`;

/** Runs one command and returns the exit code: 0 done, 1 could not, 2 not understood. */
export async function run(argv: readonly string[], terminal: Terminal): Promise<number> {
  const [group, verb, ...rest] = argv;
  try {
    if (group === 'keys' && verb === 'generate') return await keysGenerate(rest, terminal);
    if (group === 'keys' && verb === 'check') return await keysCheck(rest, terminal);
    if (group === 'keys' && verb === 'licence-secret') return await keysSecret(rest, terminal);
    throw new UsageError();
  } catch (error) {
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

/** Reads the options of a command; each of them is needed, once. */
function options<Name extends string>(
  args: readonly string[],
  names: readonly Name[],
): Record<Name, string> {
  let values: Record<string, unknown>;
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: Object.fromEntries(names.map((name) => [name, { type: 'string' as const }])),
    }));
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : undefined);
  }
  return Object.fromEntries(
    names.map((name) => {
      const value = values[name];
      if (typeof value !== 'string' || value === '') throw new UsageError(`--${name} is missing.`);
      return [name, value];
    }),
  ) as Record<Name, string>;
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

/** Groups of four, for reading aloud. */
const spaced = (hex: string): string => hex.replace(/(.{4})(?=.)/g, '$1 ');
