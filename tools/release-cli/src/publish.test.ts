import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
  type UploadPartCommandInput,
} from '@aws-sdk/client-s3';
import { newOpaqueToken } from '@sp/domain';
import { loadReleaseKeys, verifyManifest, type ReleaseKeys } from '@sp/domain/game';
import { mockClient } from 'aws-sdk-client-mock';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { generateKeys } from './keys';
import { run } from './run';

const PASSPHRASE = 'otter lamp granite violin nine';
const ORIGIN = 'https://streamerpay.example';
const NOW = new Date('2027-05-03T09:00:00Z');
const MIB = 1024 * 1024;

const SETTINGS = {
  PUBLIC_ORIGIN: ORIGIN,
  SPACES_ENDPOINT: 'https://ams3.digitaloceanspaces.com',
  BUILDS_BUCKET: 'sp-builds',
  // Made up, and shaped like no real key.
  BUILDS_ACCESS_KEY_ID: 'A'.repeat(20),
  BUILDS_SECRET_KEY: 's'.repeat(43),
};

/** What the command sends to Spaces and to the console, and what it says to the person. */
describe('release-cli publish, renew and rollback (plan 8.4)', { timeout: 60_000 }, () => {
  const s3 = mockClient(S3Client);
  let folder: string;
  let keyFile = '';
  let keys: ReleaseKeys;
  let token = '';
  /** What happened, in order: S3 commands and requests to the console. */
  let events: string[];
  let posted: unknown[];
  let answer: (method: string) => Response;
  const bytes = randomBytes(20 * MIB);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const KEY = `builds/horror/windows/${sha256}/horror-1.0.0-windows.zip`;

  beforeAll(async () => {
    folder = mkdtempSync(join(tmpdir(), 'sp-publish-'));
    const made = await generateKeys({
      dir: join(folder, 'stick'),
      slot: 'current',
      passphrase: PASSPHRASE,
    });
    keys = loadReleaseKeys(JSON.parse(readFileSync(made.publicFile, 'utf8')));
    keyFile = made.keys.find((key) => key.purpose === 'release')?.file ?? '';
    writeFileSync(join(folder, 'game.zip'), bytes);
    writeFileSync(join(folder, 'notes.txt'), '\nTwo new rooms.\r\nFewer crashes.\n\n');
  }, 60_000);
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  beforeEach(() => {
    events = [];
    posted = [];
    token = newOpaqueToken('release_token').token;
    s3.reset();
    const done = (event: string, result: object) => async () => {
      events.push(event);
      return result;
    };
    s3.on(HeadObjectCommand).callsFake(async () => {
      events.push('head');
      throw Object.assign(new Error('NotFound'), { $metadata: { httpStatusCode: 404 } });
    });
    s3.on(CreateMultipartUploadCommand).callsFake(done('create', { UploadId: 'upload-1' }));
    s3.on(UploadPartCommand).callsFake(async (input: UploadPartCommandInput) => {
      events.push('part');
      return { ETag: `"${input.PartNumber}"` };
    });
    s3.on(CompleteMultipartUploadCommand).callsFake(done('complete', {}));
    s3.on(AbortMultipartUploadCommand).callsFake(done('abort', {}));
    s3.on(PutObjectCommand).callsFake(done('put', {}));
    s3.on(ListObjectsV2Command).callsFake(done('list', {}));

    answer = (method) =>
      method === 'GET'
        ? Response.json({ keyIds: keys.signing.kids, releases: [] })
        : Response.json({ id: '01900000-0000-7000-8000-00000000000a', repeated: false });
    vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
      const headers = new Headers(init.headers);
      events.push(`${init.method} ${url.pathname}${url.search}`);
      expect(url.origin).toBe(ORIGIN);
      expect(headers.get('authorization')).toBe(`Bearer ${token}`);
      expect(headers.get('origin')).toBe(ORIGIN);
      if (typeof init.body === 'string') posted.push(JSON.parse(init.body));
      return answer(init.method ?? '');
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  const COMMAND = {
    '--game': 'horror',
    '--platform': 'windows',
    '--channel': 'stable',
    '--version': '1.0.0',
    '--build': 'game.zip',
    '--notes': 'notes.txt',
  };
  async function publish(
    change: Record<string, string> = {},
    {
      env = SETTINGS as Record<string, string>,
      stop = undefined as AbortSignal | undefined,
      confirm = change['--version'] ?? COMMAND['--version'],
    } = {},
  ) {
    const output = { out: '', said: '', asked: 0 };
    const answers = [PASSPHRASE, token];
    const args = Object.entries({ ...COMMAND, '--key': keyFile, ...change }).flat();
    const code = await run(
      ['publish', ...args.filter((arg) => arg !== '')],
      {
        out: (text) => void (output.out += text),
        say: (text) => void (output.said += text),
        askHidden: async () => answers[output.asked++] ?? '',
        ask: async () => confirm,
        cwd: folder,
      },
      () => ({ env, keys, clock: () => NOW, pause: async () => undefined, stop }),
    );
    return { code, ...output };
  }

  it('uploads the build in parts, then its signed manifest, then registers it', async () => {
    const result = await publish();
    expect(result.code, result.said).toBe(0);
    expect(events).toEqual([
      'GET /console/api/releases?game=horror&platform=windows',
      'list',
      'head',
      'create',
      'part',
      'part',
      'complete',
      'put',
      'POST /console/api/releases',
    ]);
    const target = { Bucket: 'sp-builds', Key: KEY };
    expect(s3.commandCalls(CreateMultipartUploadCommand)[0]?.args[0].input).toMatchObject(target);
    const parts = s3.commandCalls(UploadPartCommand).map((call) => call.args[0].input);
    parts.sort((a, b) => (a.PartNumber ?? 0) - (b.PartNumber ?? 0));
    expect(Buffer.concat(parts.map((part) => part.Body as Buffer)).equals(bytes)).toBe(true);

    const [registration] = posted as { signed: unknown; objectKey: string }[];
    expect(registration?.objectKey).toBe(KEY);
    expect(verifyManifest(registration?.signed, keys.signing)).toMatchObject({
      ok: true,
      manifest: {
        version: '1.0.0',
        size: bytes.length,
        sha256,
        // Trimmed, with the line ends the contract asks for.
        notes: 'Two new rooms.\nFewer crashes.',
        manifest_seq: 1,
      },
    });
    const copy = s3.commandCalls(PutObjectCommand)[0]?.args[0].input;
    expect(copy?.Key).toMatch(/^manifests\/horror\/windows\/stable\/1-[0-9a-f]{12}\.json$/);
    expect(JSON.parse(String(copy?.Body))).toEqual(registration?.signed);
  });

  it('signs nothing before the person has read what it is, and named the version', async () => {
    for (const confirm of ['', 'yes', '1.0', '1.0.1']) {
      events = [];
      const result = await publish({}, { confirm });
      expect(result).toMatchObject({ code: 1, out: '' });
      expect(result.said).toMatch(
        /This is about to be signed\.\nhorror 1\.0\.0 for windows, stable\n {2}Number {12}1\n/,
      );
      expect(result.said).toMatch(/Players have nothing in this channel yet\. That is what/);
      expect(result.said).toMatch(
        /That is not 1\.0\.0\. Nothing was signed, and nothing sent\.\n$/,
      );
      expect(events).toEqual(['GET /console/api/releases?game=horror&platform=windows', 'list']);
    }
    // A space too many is no other version.
    expect((await publish({}, { confirm: ' 1.0.0 ' })).code).toBe(0);
  });

  it('registers nothing when the bucket refuses, and says what to look at', async () => {
    s3.on(UploadPartCommand).rejects(
      Object.assign(new Error('Access Denied'), {
        name: 'AccessDenied',
        $metadata: { httpStatusCode: 403 },
      }),
    );
    const result = await publish();
    expect(result).toMatchObject({ code: 1, out: '' });
    expect(result.said).toMatch(/AccessDenied, Access Denied[\s\S]*BUILDS_ settings/);
    expect(result.said).not.toContain(SETTINGS.BUILDS_SECRET_KEY);
    expect(events.at(-1)).toBe('abort');
    expect(posted).toEqual([]);
  });

  it('stops at Ctrl+C, and leaves nothing half done in the bucket', async () => {
    const stop = new AbortController();
    s3.on(UploadPartCommand).callsFake(async (input: UploadPartCommandInput) => {
      stop.abort();
      return { ETag: `"${input.PartNumber}"` };
    });
    const result = await publish({}, { stop: stop.signal });
    expect(result).toMatchObject({ code: 1, out: '' });
    expect(result.said).toMatch(/Stopped\. Run the same command again to go on\.\n$/);
    expect(events).toContain('abort');
    expect(events).not.toContain('complete');
    expect(posted).toEqual([]);
  });

  it('registers nothing when the file changes after it was read', async () => {
    writeFileSync(join(folder, 'changing.zip'), bytes);
    s3.on(CreateMultipartUploadCommand).callsFake(async () => {
      appendFileSync(join(folder, 'changing.zip'), 'one more line');
      const again = readFileSync(join(folder, 'changing.zip'));
      again[0] = (again[0] ?? 0) ^ 1;
      writeFileSync(join(folder, 'changing.zip'), again);
      return { UploadId: 'upload-1' };
    });
    const result = await publish({ '--build': 'changing.zip' });
    expect(result).toMatchObject({ code: 1 });
    expect(result.said).toMatch(/changed while it was being uploaded/);
    expect(events).not.toContain('complete');
    expect(posted).toEqual([]);
  });

  it('finds what is wrong with a release before it asks for the passphrase', async () => {
    writeFileSync(join(folder, 'empty.zip'), '');
    writeFileSync(join(folder, 'empty.txt'), ' \n');
    writeFileSync(join(folder, 'long.txt'), 'x'.repeat(10_001));
    writeFileSync(join(folder, 'latin1.txt'), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
    for (const [change, message] of [
      [{ '--build': 'missing.zip' }, /Cannot read .*missing\.zip/],
      [{ '--build': '.' }, /Cannot read/],
      [{ '--build': 'empty.zip' }, /is empty/],
      [{ '--platform': 'macos', '--build': 'notes.txt' }, /one file: \.dmg, \.pkg, \.zip/],
      [{ '--notes': 'missing.txt' }, /Cannot read .*missing\.txt/],
      [{ '--notes': 'empty.txt' }, /empty\. Players read it/],
      [{ '--notes': 'long.txt' }, /notes must NOT have more than 10000 characters|notes/],
      [{ '--notes': 'latin1.txt' }, /not a plain text file/],
      [{ '--version': '1.0' }, /version/],
      [{ '--game': 'Horror Game' }, /game/],
      [{ '--min-supported': '1.0.1' }, /oldest supported version is newer/],
    ] as [Record<string, string>, RegExp][]) {
      const result = await publish(change);
      expect(result, JSON.stringify(change)).toMatchObject({ code: 1, asked: 0, out: '' });
      expect(result.said).toMatch(message);
    }
    expect(events).toEqual([]);
  });

  it('needs its settings, and an address the token is safe on', async () => {
    const { BUILDS_SECRET_KEY: _left, ...without } = SETTINGS;
    for (const [env, message] of [
      [without, /BUILDS_SECRET_KEY is missing/],
      [{ ...SETTINGS, PUBLIC_ORIGIN: 'http://streamerpay.example' }, /PUBLIC_ORIGIN .*https/],
      [{ ...SETTINGS, LOCAL_STORAGE_DIR: folder }, /LOCAL_STORAGE_DIR/],
      [{}, /PUBLIC_ORIGIN is missing/],
    ] as [Record<string, string>, RegExp][]) {
      const result = await publish({}, { env });
      expect(result).toMatchObject({ code: 1, asked: 0 });
      expect(result.said).toMatch(message);
      expect(result.said).not.toContain(SETTINGS.BUILDS_SECRET_KEY);
    }
    expect(events).toEqual([]);
  });

  it('takes no answer that is not the console’s', async () => {
    for (const [reply, message] of [
      [
        new Response(null, { status: 308, headers: { location: 'https://evil.example/' } }),
        /sends its visitors to another address/,
      ],
      [new Response('<!doctype html>', { status: 200 }), /does not understand/],
      [Response.json({ keyIds: [], releases: [] }), /does not know release-[0-9a-f]{12} yet/],
      [Response.json({ keyIds: keys.signing.kids, releases: [{}] }), /does not understand/],
      [
        Response.json(
          {
            error: {
              code: 'not_found',
              message: 'There is no game by that name.',
              requestId: 'r1',
            },
          },
          { status: 404 },
        ),
        /There is no game by that name\. \(request r1\)/,
      ],
    ] as [Response, RegExp][]) {
      events = [];
      answer = () => reply;
      const result = await publish();
      expect(result).toMatchObject({ code: 1, out: '' });
      expect(result.said).toMatch(message);
      expect(events).toHaveLength(1);
    }
  });

  it('explains itself when it is not understood', async () => {
    const say = async (argv: string[]) => {
      const output = { said: '' };
      const code = await run(argv, {
        out: () => undefined,
        say: (text) => void (output.said += text),
        askHidden: async () => '',
        ask: async () => '',
        cwd: folder,
      });
      return { code, ...output };
    };
    for (const argv of [
      ['publish'],
      ['publish', '--game', 'horror'],
      ['rollback', '--game', 'horror', '--platform', 'windows', '--channel', 'stable'],
      ['rollback', '--version', '1.0.0'],
      ['renew', '--game', 'horror', '--platform', 'windows', '--channel', 'stable'],
      // Which version it is about is for the person to say.
      [
        ...['renew', '--game', 'horror', '--platform', 'windows', '--channel', 'stable'],
        ...['--key', 'release.pem'],
      ],
      ['renew', '--to', '1.0.0'],
    ]) {
      const result = await say(argv);
      expect(result.code).toBe(2);
      expect(result.said).toContain('Usage: pnpm release-cli');
    }
    expect((await publish({ '--platform': 'linux' })).said).toMatch(/--platform is windows or mac/);
    expect((await publish({ '--channel': 'beta' })).code).toBe(2);
    expect((await publish({ '--passphrase': 'in the open' })).code).toBe(2);
    expect(events).toEqual([]);
  });
});
