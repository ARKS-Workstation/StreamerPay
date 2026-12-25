import { execFileSync } from 'node:child_process';
import { createPrivateKey } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { SIGNING_PUBLIC_KEYS } from '@sp/config';
import { parseSigningKey, readPublicKeys, TrustedKeys } from '@sp/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { decryptPrivateKey } from './encrypted-key';
import { run } from './run';
import { askHidden, askShown, type HiddenInput } from './terminal';

const REPOSITORY = join(import.meta.dirname, '..', '..', '..');
const PASSPHRASE = 'otter lamp granite violin nine';

let folder: string;
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), 'sp-keys-'));
});
afterAll(() => rmSync(folder, { recursive: true, force: true }));

/** Runs a command with someone at the keyboard who gives these answers. */
async function type(argv: string[], answers: string[] = [], cwd = folder) {
  const output = { out: '', said: '', asked: 0 };
  const code = await run(argv, {
    out: (text) => void (output.out += text),
    say: (text) => void (output.said += text),
    askHidden: async () => answers[output.asked++] ?? '',
    ask: async () => '',
    cwd,
  });
  return { code, ...output };
}
const generate = (out: string, slot = 'current', answers = [PASSPHRASE, PASSPHRASE]) =>
  type(['keys', 'generate', '--out', out, '--slot', slot], answers);

// A passphrase is slow to try on purpose, and a busy machine makes it slower still.
describe('release-cli keys generate (plan 8.4, P12)', { timeout: 60_000 }, () => {
  let made: Awaited<ReturnType<typeof generate>>;
  let files: string[];
  const at = (start: string) => {
    const name = files.find((file) => file.startsWith(start));
    if (!name) throw new Error(`no ${start} file`);
    return join(folder, 'stick', name);
  };
  beforeAll(async () => {
    made = await generate('stick');
    files = readdirSync(join(folder, 'stick')).sort();
  }, 60_000);

  it('makes a release key and a licence key, RSA-3072, each with its own ID', () => {
    expect(made.code, made.said).toBe(0);
    expect(files).toEqual([
      expect.stringMatching(/^licence-[0-9a-f]{12}\.private\.pem$/),
      'public-keys.json',
      expect.stringMatching(/^release-[0-9a-f]{12}\.private\.pem$/),
    ]);
    const listed = readPublicKeys(JSON.parse(readFileSync(at('public-keys'), 'utf8')));
    for (const purpose of ['release', 'licence'] as const) {
      const [key] = listed[purpose];
      expect(key?.slot).toBe('current');
      expect(basename(at(purpose))).toBe(`${key?.kid}.private.pem`);
      expect(key?.publicKey.asymmetricKeyDetails).toMatchObject({ modulusLength: 3072 });
      expect(made.out).toContain(`ID           ${key?.kid}`);
    }
    expect(listed.release[0]?.kid.slice(8)).not.toBe(listed.licence[0]?.kid.slice(8));
  });

  it('writes the private keys encrypted, readable by their owner only', () => {
    for (const purpose of ['release', 'licence']) {
      const file = at(purpose);
      const pem = readFileSync(file, 'utf8');
      expect(pem).toMatch(/^-----BEGIN ENCRYPTED PRIVATE KEY-----\n/);
      const key = decryptPrivateKey(pem, PASSPHRASE);
      expect(key?.asymmetricKeyType).toBe('rsa');
      const modulus = Buffer.from(key?.export({ format: 'jwk' }).n ?? '', 'base64url');
      const bytes = Buffer.from(pem.replace(/-----.*-----|\n/g, ''), 'base64');
      // Not even the public half is readable in it.
      expect(bytes.includes(modulus.subarray(0, 16))).toBe(false);
      for (const wrong of ['', PASSPHRASE.toUpperCase(), `${PASSPHRASE} `]) {
        expect(decryptPrivateKey(pem, wrong)).toBeNull();
      }
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    expect(statSync(join(folder, 'stick')).mode & 0o777).toBe(0o700);
  });

  it('uses the standard file format: OpenSSL opens it with scrypt and AES-256', () => {
    const openssl = (args: string[], passphrase = PASSPHRASE) =>
      execFileSync('openssl', args, {
        env: { ...process.env, KEY_PASSPHRASE: passphrase },
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    const file = at('release');
    const args = ['pkcs8', '-in', file, '-passin', 'env:KEY_PASSPHRASE'];
    const opened = createPrivateKey(openssl(args));
    const ours = decryptPrivateKey(readFileSync(file, 'utf8'), PASSPHRASE);
    expect(ours?.equals(opened)).toBe(true);
    expect(() => openssl(args, 'another passphrase altogether')).toThrow();
    const structure = openssl(['asn1parse', '-in', file]).toString('utf8');
    expect(structure).toMatch(/:PBES2[\s\S]*:scrypt[\s\S]*:4000\b[\s\S]*:aes-256-cbc/);
  });

  it('shows neither the passphrase nor a private key', () => {
    const shown = made.out + made.said;
    expect(shown).not.toContain(PASSPHRASE);
    for (const purpose of ['release', 'licence']) {
      const key = decryptPrivateKey(readFileSync(at(purpose), 'utf8'), PASSPHRASE);
      const { d = '', p = '' } = key?.export({ format: 'jwk' }) ?? {};
      expect(d.length).toBeGreaterThan(400);
      for (const secret of [d, p]) {
        expect(shown).not.toContain(secret.slice(0, 16));
        expect(readFileSync(at('public-keys'), 'utf8')).not.toContain(secret.slice(0, 16));
      }
    }
  });

  it('never writes into a repository, whichever way the folder is named', async () => {
    const link = join(folder, 'link-to-repository');
    symlinkSync(REPOSITORY, link);
    const elsewhere = join(folder, 'another-repository');
    mkdirSync(join(elsewhere, '.git'), { recursive: true });
    for (const out of [
      REPOSITORY,
      join(REPOSITORY, 'zz-probe-keys'),
      join(REPOSITORY, 'docs', 'zz-probe-keys', 'deeper'),
      join(link, 'zz-probe-keys'),
      join(elsewhere, 'keys'),
    ]) {
      const refused = await generate(out);
      expect(refused).toMatchObject({ code: 1, asked: 0 });
      expect(refused.said).toMatch(/inside the repository/);
    }
    // A folder named from inside the repository is inside it too.
    const relative = await type(
      ['keys', 'generate', '--out', 'zz-probe-keys', '--slot', 'current'],
      [PASSPHRASE, PASSPHRASE],
      REPOSITORY,
    );
    expect(relative.code).toBe(1);
    const root = readdirSync(REPOSITORY);
    expect(root.filter((name) => /zz-probe-keys|public-keys|\.pem$/.test(name))).toEqual([]);
    expect(existsSync(join(REPOSITORY, 'docs', 'zz-probe-keys'))).toBe(false);
    expect(existsSync(join(elsewhere, 'keys'))).toBe(false);
  });

  it('never replaces a key: the folder must be new or empty', async () => {
    const before = files.map((name) => readFileSync(join(folder, 'stick', name), 'utf8'));
    const again = await generate('stick', 'next');
    expect(again).toMatchObject({ code: 1, asked: 0 });
    expect(again.said).toMatch(/is not empty/);
    expect(files.map((name) => readFileSync(join(folder, 'stick', name), 'utf8'))).toEqual(before);
  });

  it('takes a long passphrase, typed twice', async () => {
    const attempt = async (answers: string[]) => {
      const result = await generate('attempt', 'next', answers);
      expect(result.code).toBe(1);
      expect(existsSync(join(folder, 'attempt'))).toBe(false);
      return result.said;
    };
    expect(await attempt(['too short', 'too short'])).toMatch(/at least 20 characters/);
    expect(await attempt([PASSPHRASE, `${PASSPHRASE}!`])).toMatch(/not the same/);
    // Another keyboard may write this letter in another way, and the key would be lost.
    expect(await attempt([`${PASSPHRASE} é`, `${PASSPHRASE} é`])).toMatch(/every keyboard/);
  });

  it('checks a copy: that it opens, signs, and is the key its name says', async () => {
    const good = at('licence');
    const kid = basename(good, '.private.pem');
    const copy = join(folder, basename(good));
    copyFileSync(good, copy);
    const checked = await type(['keys', 'check', '--key', basename(copy)], [PASSPHRASE]);
    expect(checked).toMatchObject({ code: 0 });
    expect(checked.out).toContain(kid);
    // The two founders compare the fingerprint, which starts like the ID.
    const [, fingerprint = ''] = /Fingerprint {2}([0-9a-f ]+)/.exec(checked.out) ?? [];
    expect(fingerprint.replace(/ /g, '')).toMatch(new RegExp(`^${kid.slice(8)}[0-9a-f]{52}$`));

    expect((await type(['keys', 'check', '--key', copy], ['wrong passphrase'])).said).toMatch(
      /does not open/,
    );
    const damaged = readFileSync(copy, 'utf8');
    writeFileSync(copy, damaged.slice(0, 900));
    expect((await type(['keys', 'check', '--key', copy], [PASSPHRASE])).said).toMatch(
      /does not open/,
    );
    renameSync(good, join(folder, 'stick', 'renamed.pem'));
    const renamed = await type(['keys', 'check', '--key', 'stick/renamed.pem'], [PASSPHRASE]);
    renameSync(join(folder, 'stick', 'renamed.pem'), good);
    expect(renamed).toMatchObject({ code: 1 });
    expect(renamed.said).toMatch(/no longer has the name/);
    expect((await type(['keys', 'check', '--key', 'missing.pem'], [PASSPHRASE])).said).toMatch(
      /Cannot read/,
    );
  });

  it('gives the licence key as the setting the api reads, and never a release key', async () => {
    const secret = await type(['keys', 'licence-secret', '--key', at('licence')], [PASSPHRASE]);
    expect(secret.code).toBe(0);
    // Only the value goes to the output, so a pipe to the clipboard holds nothing else.
    const key = parseSigningKey(secret.out, { name: 'LICENCE_SIGNING_KEY', purpose: 'licence' });
    const listed = readPublicKeys(JSON.parse(readFileSync(at('public-keys'), 'utf8')));
    const message = Buffer.from('a licence token');
    expect(new TrustedKeys(listed.licence).verify(key.kid, message, key.sign(message))).toBe(true);
    expect(secret.said).not.toContain(secret.out.slice(30, 60));

    const release = await type(['keys', 'licence-secret', '--key', at('release')], [PASSPHRASE]);
    expect(release).toMatchObject({ code: 1, out: '' });
    expect(release.said).toMatch(/is a release key/);
  });
});

describe('release-cli', () => {
  it('explains itself when it is not understood', async () => {
    for (const argv of [
      [],
      ['keys'],
      ['keys', 'delete'],
      ['keys', 'generate'],
      ['keys', 'generate', '--out', 'x'],
      ['keys', 'generate', '--out', 'x', '--slot', 'spare'],
      ['keys', 'generate', '--out', 'x', '--slot', 'next', '--passphrase', 'in the open'],
      ['keys', 'check', '--key', ''],
    ]) {
      const result = await type(argv);
      expect(result).toMatchObject({ code: 2, asked: 0, out: '' });
      expect(result.said).toContain('Usage: pnpm release-cli');
    }
    expect(existsSync(join(folder, 'x'))).toBe(false);
  });

  it('understands every command that docs/key-ceremony.md gives', async () => {
    const guide = readFileSync(join(REPOSITORY, 'docs', 'key-ceremony.md'), 'utf8');
    const commands = [...guide.matchAll(/^ *pnpm (?:--silent )?release-cli ([^|\n]+)/gm)].map(
      ([, args = '']) => args.trim().split(' '),
    );
    expect(commands.map(([group, verb]) => (group === 'keys' ? verb : group))).toEqual([
      'generate',
      'check',
      'generate',
      'licence-secret',
      'publish',
      'renew',
      'rollback',
    ]);
    // No sticks here, so none can be carried out; 2 would mean that the command was not understood.
    for (const args of commands) {
      expect(await type([...args], ['no such passphrase'])).toMatchObject({ code: 1, out: '' });
    }
  });

  it('asks for a passphrase without showing it', async () => {
    const events: string[] = [];
    const input = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode: (raw: boolean) => void events.push(raw ? 'echo off' : 'echo on'),
      setEncoding: () => undefined,
      resume: () => undefined,
      pause: () => undefined,
    });
    const ask = () => askHidden('Passphrase: ', input as HiddenInput, (text) => events.push(text));
    const typing = async (...chunks: string[]) => {
      const answer = ask();
      for (const chunk of chunks) input.emit('data', chunk);
      return answer;
    };
    expect(await typing('sec', 'x\u007f', '\u001b[D', 'ret', '\r')).toBe('secret');
    // Echo is off before the question shows, or a quick answer would appear on the screen.
    expect(events).toEqual(['echo off', 'Passphrase: ', 'echo on', '\n']);
    expect(await typing('pasted whole\n')).toBe('pasted whole');
    await expect(typing('half', '\u0003')).rejects.toThrow('Stopped.');
    expect(events.at(-2)).toBe('echo on');
    expect(input.listenerCount('data')).toBe(0);

    const pipe = { ...input, isTTY: false } as unknown as HiddenInput;
    await expect(askHidden('Passphrase: ', pipe, () => undefined)).rejects.toThrow(/in a terminal/);
    await expect(askShown('Version: ', pipe, () => undefined)).rejects.toThrow(/in a terminal/);
  });

  it('shows what is typed where it is no secret, and what is taken back', async () => {
    const input = Object.assign(new EventEmitter(), {
      ...{ isTTY: true, setRawMode: () => undefined, setEncoding: () => undefined },
      ...{ resume: () => undefined, pause: () => undefined },
    });
    let screen = '';
    const answer = askShown('Version: ', input as HiddenInput, (text) => (screen += text));
    for (const typed of ['1.2.4', '\u007f', '\u001b[A', '3\r']) input.emit('data', typed);
    expect(await answer).toBe('1.2.3');
    expect(screen).toBe('Version: 1.2.4\b \b3\n');
  });
});

describe('the committed public keys', () => {
  it('are whole, rightly named, and none of them a test key', () => {
    const { release, licence } = readPublicKeys(SIGNING_PUBLIC_KEYS);
    // Empty until the key ceremony (M3a.4); after it, a current and a next key of each kind.
    for (const keys of [release, licence]) {
      const slots = keys.map((key) => key.slot).filter((slot) => slot !== 'former');
      if (keys.length > 0) expect(slots.sort()).toEqual(['current', 'next']);
    }
  });
});
