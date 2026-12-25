import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buffer } from 'node:stream/consumers';

import {
  createSessionStore,
  currentRelease,
  endOwnReleaseToken,
  findRelease,
  issueConsoleInvite,
  issueReleaseToken,
  liveReleases,
  migrate,
  registerRelease,
  type RateLimiter,
  type SessionStore,
} from '@sp/db';
import {
  acceptManifest,
  buildManifest,
  buildObjectKey,
  compareVersions,
  loadReleaseKeys,
  manifestObjectKey,
  oldestPlaying,
  signManifest,
  verifyManifest,
  type NewManifest,
  type ReleaseKeys,
  type ReleaseListing,
} from '@sp/domain/game';
import { publicSigningKey, SigningKey } from '@sp/domain';
import { generateKeys, openKeyFile, run, type ReleaseTools } from '@sp/release-cli';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import { NextRequest } from 'next/server';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { releaseCommand, type LiveChange } from './console-ui/release-commands';
import { consoleRoutes } from './lib/console';
import { liveRow, releaseRow } from './lib/release-view';
import { readReleaseKeys, releaseRoutes, type ReleaseDeps } from './lib/releases';
import { proxy } from './proxy';

const PASSPHRASE = 'otter lamp granite violin nine';
const NOW = new Date('2027-05-03T09:00:00Z');
const TARGET = ['--game', 'horror', '--platform', 'windows', '--channel', 'stable'];

/**
 * Registering releases from `release-cli` (plan 8.4) and publishing them: the real command, over
 * HTTP, through the site's proxy to the real routes and database. Only the bucket is a folder.
 */
describe('release-cli and the console (plan 8.4)', { timeout: 60_000 }, () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  let folder = '';
  let server: Server;
  let origin = '';
  let keys: ReleaseKeys;
  /** The same keys after a rotation: the current one is former, and the next one current. */
  let rotatedKeys: ReleaseKeys;
  let keyFile = '';
  let nextKeyFile = '';
  let licenceKeyFile = '';
  let signer: SigningKey;
  let ada = '';
  let now = NOW;
  let limiter: RateLimiter = { check: async () => ({ allowed: true }) };

  const deps = (): ReleaseDeps => ({
    sql: app,
    sessions,
    limiter,
    origin,
    env: { TRUSTED_PROXY_HEADER: undefined },
    clock: () => now,
    keys,
  });
  const routes = () => releaseRoutes(deps);

  /** Everything the site was sent, and what a test does before or instead of an answer. */
  let requests: { method: string; path: string; all: string }[] = [];
  let before: (request: NextRequest) => Promise<void> = async () => undefined;
  let lose: (request: NextRequest) => boolean = () => false;
  /** What a site that somebody has taken over answers when it is asked for the releases. */
  let answers: ((request: NextRequest) => Promise<Response>) | null = null;

  async function serve(incoming: IncomingMessage, outgoing: ServerResponse): Promise<void> {
    const body = await buffer(incoming);
    const method = incoming.method ?? 'GET';
    const request = new NextRequest(new URL(incoming.url ?? '/', origin), {
      method,
      headers: Object.entries(incoming.headers).map(([name, value]): [string, string] => [
        name,
        String(value),
      ]),
      ...(method === 'GET' ? {} : { body }),
    });
    const { pathname, search } = request.nextUrl;
    requests.push({
      method,
      path: pathname + search,
      all: `${JSON.stringify(incoming.headers)}\n${body.toString()}`,
    });
    let response: Response = await proxy(request);
    if (response.headers.get('x-middleware-next')) {
      await before(request);
      const publishing = /^\/console\/api\/releases\/([^/]+)\/publish$/.exec(pathname);
      if (publishing) response = await routes().publish(request, publishing[1] ?? '');
      else if (pathname !== '/console/api/releases')
        response = new Response('Not found', { status: 404 });
      else
        response = await (method === 'GET' ? (answers ?? routes().list) : routes().register)(
          request,
        );
    }
    if (lose(request)) return void outgoing.destroy();
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  }

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    sessions = createSessionStore(app, { clock: () => now });
    ada = (await issueConsoleInvite(db.sql, { email: 'ada@owner.test', now })).userId;

    folder = mkdtempSync(join(tmpdir(), 'sp-release-'));
    const current = await generateKeys({
      dir: join(folder, 'current'),
      slot: 'current',
      passphrase: PASSPHRASE,
    });
    const next = await generateKeys({
      dir: join(folder, 'next'),
      slot: 'next',
      passphrase: PASSPHRASE,
    });
    const listed = [current, next].map(
      ({ publicFile }) =>
        JSON.parse(readFileSync(publicFile, 'utf8')) as Record<'release' | 'licence', unknown[]>,
    );
    const release = listed.flatMap((list) => list.release) as { slot: string }[];
    keys = loadReleaseKeys({ release, licence: listed.flatMap(({ licence }) => licence) });
    rotatedKeys = loadReleaseKeys({
      release: release.map((key) => ({
        ...key,
        slot: key.slot === 'current' ? 'former' : 'current',
      })),
      licence: [],
    });
    const fileOf = (made: typeof current, purpose: string) =>
      made.keys.find((key) => key.purpose === purpose)?.file ?? '';
    keyFile = fileOf(current, 'release');
    nextKeyFile = fileOf(next, 'release');
    licenceKeyFile = fileOf(current, 'licence');
    const { kid, privateKey } = await openKeyFile(keyFile, PASSPHRASE);
    signer = new SigningKey(kid, privateKey);

    server = createServer((request, response) => {
      serve(request, response).catch((error: unknown) => {
        // A fault in the test itself, which the command would take for a site that is down.
        console.error(error);
        response.destroy();
      });
    });
    await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('PUBLIC_ORIGIN', origin);
  }, DATABASE_HOOK_TIMEOUT_MS + 60_000);

  afterEach(() => {
    requests = [];
    before = async () => undefined;
    lose = () => false;
    answers = null;
    limiter = { check: async () => ({ allowed: true }) };
    now = NOW;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    server.closeAllConnections();
    await new Promise((closed) => server.close(closed));
    await app.end({ timeout: 5 });
    rmSync(folder, { recursive: true, force: true });
  });

  const makeToken = async () =>
    (await issueReleaseToken(app, { founderId: ada, reason: 'A release', now })).token;

  /**
   * Runs a command with someone at the keyboard who gives these answers. `confirm` is the version
   * they type before it is signed: the one they asked for, unless they are asked about another.
   */
  async function type(
    argv: string[],
    answers: (string | (() => Promise<string>))[],
    confirm = argv.find((_, i) => /^--(?:version|to)$/.test(argv[i - 1] ?? '')) ?? '',
  ) {
    const output = { out: '', said: '', asked: [] as string[] };
    const tools: ReleaseTools = {
      env: { PUBLIC_ORIGIN: origin, LOCAL_STORAGE_DIR: join(folder, 'bucket') },
      keys,
      clock: () => now,
      pause: async () => undefined,
    };
    const terminal = {
      out: (text: string) => void (output.out += text),
      say: (text: string) => void (output.said += text),
      askHidden: async (question: string) => {
        const answer = answers[output.asked.length] ?? '';
        output.asked.push(question.trim());
        return typeof answer === 'string' ? answer : await answer();
      },
      ask: async (question: string) => {
        output.said += question;
        return confirm;
      },
      cwd: folder,
    };
    return { code: await run(argv, terminal, () => tools), ...output };
  }

  const build = (name: string, bytes = randomBytes(200_000)) => {
    writeFileSync(join(folder, name), bytes);
    return { name, bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
  };
  const notes = (text: string) => {
    writeFileSync(join(folder, 'notes.txt'), text);
    return 'notes.txt';
  };
  const publish = (
    version: string,
    file: string,
    {
      target = TARGET,
      more = [] as string[],
      key = keyFile,
      answers = [PASSPHRASE, makeToken],
    } = {},
  ) =>
    type(
      ['publish', ...target, '--version', version, '--build', file, '--key', key].concat(
        '--notes',
        notes(`What is new in ${version}`),
        more,
      ),
      answers,
    );

  interface Row {
    id: string;
    version: string;
    manifest_seq: number;
    sha256: string;
    object_key: string;
    manifest: Buffer;
    signature: Buffer;
    key_id: string;
    published: boolean;
    verified: boolean;
  }
  const releases = (game = 'horror', platform = 'windows', channel = 'stable') => db.sql<Row[]>`
    SELECT r.id, version, manifest_seq::int, sha256, object_key, manifest, signature, key_id,
           published_at IS NOT NULL AS published, hash_verified_at IS NOT NULL AS verified
    FROM releases r JOIN games g ON g.id = r.game_id
    WHERE g.slug = ${game} AND platform = ${platform} AND channel = ${channel}
    ORDER BY manifest_seq
  `;
  /** What the check of the stored file and a founder do next. */
  const goLive = async (id: string) => {
    await db.sql`UPDATE releases SET hash_verified_at = now() WHERE id = ${id}`;
    await db.sql`UPDATE releases SET published_at = now() WHERE id = ${id}`;
  };
  const signedOf = (row: Pick<Row, 'manifest' | 'signature' | 'key_id'>) => ({
    payload_b64: row.manifest.toString('base64'),
    sig_b64: row.signature.toString('base64'),
    key_id: row.key_id,
  });
  const inBucket = (key: string) => join(folder, 'bucket', 'builds', key);
  const code = async (response: Response) =>
    ((await response.json()) as { error?: { code: string } }).error?.code;
  const cookieOf = async (method: 'passkey' | 'email_code') =>
    `__Host-sp_session=${(await sessions.signIn({ userId: ada, method })).token}`;

  it('publish stores a build, signs it here and registers it, for a founder to publish', async () => {
    const file = build('horror.zip');
    const result = await publish('1.0.0', file.name);
    expect(result.code, result.said).toBe(0);
    expect(result.asked).toEqual(['Passphrase:', 'Release token:']);
    expect(result.said).toMatch(/Uploading 0\.2 MB.*100%/);
    expect(result.said).toContain(`${origin}/console/releases`);
    expect(result.out).toContain('horror 1.0.0 for windows, stable');

    const [row] = await releases();
    expect(row).toMatchObject({
      version: '1.0.0',
      manifest_seq: 1,
      sha256: file.sha256,
      object_key: `builds/horror/windows/${file.sha256}/horror-1.0.0-windows.zip`,
      key_id: signer.kid,
      published: false,
      verified: false,
    });
    expect(readFileSync(inBucket(row?.object_key ?? ''))).toEqual(file.bytes);
    // The bytes that were signed are the ones the games will get.
    const signed = signedOf(row as Row);
    const verdict = acceptManifest(signed, {
      trusted: keys.signing,
      target: { game: 'horror', platform: 'windows', channel: 'stable' },
      now,
      lastSeq: null,
    });
    expect(verdict).toMatchObject({
      ok: true,
      manifest: {
        version: '1.0.0',
        required: false,
        min_supported: '1.0.0',
        size: 200_000,
        notes: 'What is new in 1.0.0',
        sha256: file.sha256,
        issued_at: '2027-05-03T09:00:00Z',
        expires_at: '2028-05-02T09:00:00Z',
      },
    });
    // The signed manifest is kept beside the build.
    const copies = readdirSync(inBucket('manifests/horror/windows/stable'));
    expect(copies).toEqual([expect.stringMatching(/^1-[0-9a-f]{12}\.json$/)]);
    expect(
      JSON.parse(readFileSync(inBucket(`manifests/horror/windows/stable/${copies[0]}`), 'utf8')),
    ).toEqual(signed);

    const [audit] = await db.sql`
      SELECT actor, entity FROM audit_log WHERE action = 'release.register'
    `;
    expect(audit).toEqual({ actor: `founder:${ada}`, entity: `release:${row?.id}` });
  });

  it('keeps the passphrase, the token and the private key to where they belong', async () => {
    let token = '';
    const result = await publish('1.0.0', build('horror-secret.zip').name, {
      answers: [PASSPHRASE, async () => (token = await makeToken())],
    });
    expect(result.code, result.said).toBe(0);
    const { privateKey } = await openKeyFile(keyFile, PASSPHRASE);
    const secret = privateKey.export({ format: 'jwk' }).d ?? '';
    const sent = requests.map(({ all }) => all).join('\n');
    expect(sent).toContain(`Bearer ${token}`);
    for (const text of [sent, result.out, result.said, requests.map((r) => r.path).join()]) {
      expect(text).not.toContain(PASSPHRASE);
      expect(text).not.toContain(secret.slice(0, 24));
      if (text !== sent) expect(text).not.toContain(token);
    }
    // Every request came from the site's own origin, so it passes the check against forged ones.
    expect(requests.every(({ all }) => all.includes(`"origin":"${origin}"`))).toBe(true);
  });

  it('a passphrase typed in place of the token never leaves the computer', async () => {
    const result = await publish('1.0.1', build('horror-101.zip').name, {
      answers: [PASSPHRASE, PASSPHRASE, 'sprt_short', ''],
    });
    expect(result).toMatchObject({ code: 1 });
    expect(result.said).toMatch(/not a release token/);
    expect(result.said).toContain(`${origin}/console/account`);
    expect(requests).toEqual([]);
  });

  it('counts on from what our keys signed, and keeps the oldest supported version', async () => {
    const [first] = (await releases()).slice(-1);
    await goLive(first?.id ?? '');
    const second = await publish('1.1.0', build('horror-110.zip').name, {
      more: ['--min-supported', '1.0.0', '--required'],
    });
    expect(second.code, second.said).toBe(0);
    // Whoever has another version cannot play until they have this one.
    expect(second.out).toMatch(/Oldest supported {2}1\.1\.0\n {2}Update now {8}yes/);
    await goLive((await releases()).at(-1)?.id ?? '');
    const third = await publish('1.2.0', build('horror-120.dmg').name);
    expect(third).toMatchObject({ code: 1, asked: [] });
    expect(third.said).toMatch(/one file: \.zip, \.exe, \.msi/);
    const fourth = await publish('1.2.0', build('horror-120.exe').name, { key: nextKeyFile });
    expect(fourth.code, fourth.said).toBe(0);
    // Nobody had to be told that 1.0.0 is over: it was, and it stays so.
    expect(fourth.out).toMatch(/Oldest supported {2}1\.1\.0\n {2}Update now {8}no/);
    const all = await releases();
    expect(all.map((row) => row.manifest_seq)).toEqual(all.map((_, i) => i + 1));
    // The next key signs too: the games have it already.
    expect(all.at(-1)?.key_id).toBe((await openKeyFile(nextKeyFile, PASSPHRASE)).kid);
  });

  it('refuses a version that players have moved past, or that they know as another build', async () => {
    await goLive((await releases()).at(-1)?.id ?? '');
    const file = build('horror-other.zip');
    const count = (await releases()).length;
    const older = await publish('1.1.9', file.name);
    expect(older).toMatchObject({ code: 1 });
    expect(older.said).toMatch(/already have 1\.2\.0[\s\S]*release-cli rollback/);
    const same = await publish('1.2.0+2', file.name);
    expect(same).toMatchObject({ code: 1 });
    expect(same.said).toMatch(/another build with version 1\.2\.0/);
    expect(await releases()).toHaveLength(count);
    expect(existsSync(inBucket(`builds/horror/windows/${file.sha256}`))).toBe(false);
  });

  it('does not send a build twice, unless it is told to', async () => {
    const again = await publish('1.2.0', 'horror-120.exe');
    expect(again.code, again.said).toBe(0);
    expect(again.said).toMatch(/The bucket has this build already/);
    const key = (await releases()).at(-1)?.object_key ?? '';
    const whole = readFileSync(inBucket(key));
    // The same size, and not the build: only sending it again helps.
    writeFileSync(inBucket(key), Buffer.alloc(whole.length));
    const forced = await publish('1.2.0', 'horror-120.exe', { more: ['--upload-again'] });
    expect(forced.code, forced.said).toBe(0);
    expect(readFileSync(inBucket(key))).toEqual(whole);

    // Once the check of the stored file has found another one there, nobody has to tell it.
    writeFileSync(inBucket(key), Buffer.alloc(whole.length));
    await db.sql`
      UPDATE releases SET hash_failure = 'different', hash_failed_at = now()
      WHERE id = ${(await releases()).at(-1)?.id ?? ''}
    `;
    const repaired = await publish('1.2.0', 'horror-120.exe');
    expect(repaired.code, repaired.said).toBe(0);
    expect(repaired.said).toMatch(/a wrong file for this build, so it is replaced/);
    expect(readFileSync(inBucket(key))).toEqual(whole);
  });

  it('rollback signs a higher manifest that points at the older build', async () => {
    const game = { lastSeq: (await releases()).at(-1)?.manifest_seq ?? 0 };
    const back = (more: string[] = [], to = '1.1.0') =>
      type(['rollback', ...TARGET, '--to', to, '--key', keyFile, ...more], [PASSPHRASE, makeToken]);
    const result = await back(['--required']);
    expect(result.code, result.said).toBe(0);
    const all = await releases();
    const [older, rolled] = [all.find((row) => row.version === '1.1.0'), all.at(-1)];
    expect(rolled).toMatchObject({
      version: '1.1.0',
      manifest_seq: game.lastSeq + 1,
      sha256: older?.sha256,
      object_key: older?.object_key,
      published: false,
      // The stored file is checked again before anyone gets it.
      verified: false,
    });
    const verdict = acceptManifest(signedOf(rolled as Row), {
      trusted: keys.signing,
      target: { game: 'horror', platform: 'windows', channel: 'stable' },
      now,
      ...game,
    });
    expect(verdict).toMatchObject({
      ok: true,
      manifest: { required: true, min_supported: '1.1.0', notes: 'What is new in 1.1.0' },
    });

    await goLive(rolled?.id ?? '');
    const twice = await back();
    expect(twice).toMatchObject({ code: 1 });
    expect(twice.said).toMatch(/1\.1\.0 is what players have now/);
    // Forward again, with words of its own.
    const forward = await back(['--notes', notes('Fixed on our side.')], '1.2.0');
    expect(forward.code, forward.said).toBe(0);
    const last = verifyManifest(signedOf((await releases()).at(-1) as Row), keys.signing);
    expect(last).toMatchObject({ manifest: { version: '1.2.0', notes: 'Fixed on our side.' } });
  });

  it('rollback takes only a build that players had and that is still there', async () => {
    const back = (to: string, target = TARGET) =>
      type(['rollback', ...target, '--to', to, '--key', keyFile], [PASSPHRASE, makeToken]);
    expect((await back('0.9.0')).said).toMatch(/never had 0\.9\.0 in stable\. They had 1\.1\.0, 1/);
    const elsewhere = ['--game', 'cozy', '--platform', 'macos', '--channel', 'early'];
    expect((await back('1.0.0', elsewhere)).said).toMatch(/They had nothing yet/);
    const first = (await releases()).find((row) => row.published && row.version === '1.0.0');
    rmSync(inBucket(first?.object_key ?? ''));
    const gone = await back('1.0.0');
    expect(gone).toMatchObject({ code: 1 });
    expect(gone.said).toMatch(/no longer has the build of 1\.0\.0/);
  });

  it('asks for another token when the first has ended, and goes on where it was', async () => {
    before = async ({ method }) => {
      if (method === 'POST') {
        before = async () => undefined;
        await endOwnReleaseToken(app, { founderId: ada, now });
      }
    };
    const count = (await releases()).length;
    const result = await publish('1.3.0', build('horror-130.zip').name, {
      answers: [PASSPHRASE, makeToken, makeToken],
    });
    expect(result.code, result.said).toBe(0);
    expect(result.asked).toEqual(['Passphrase:', 'Release token:', 'Release token:']);
    expect(result.said).toMatch(/does not work any more/);
    expect(await releases()).toHaveLength(count + 1);
  });

  it('asks again when an answer is lost, and registers one release', async () => {
    const count = (await releases()).length;
    let lost = 0;
    lose = ({ method }) => method === 'POST' && (lost += 1) < 3;
    const result = await publish('1.4.0', build('horror-140.zip').name);
    expect(result.code, result.said).toBe(0);
    expect(requests.filter(({ method }) => method === 'POST')).toHaveLength(3);
    expect(await releases()).toHaveLength(count + 1);
  });

  it('gives up when the site does not answer at all', async () => {
    lose = () => true;
    const result = await publish('1.5.0', build('horror-150.zip').name);
    expect(result).toMatchObject({ code: 1 });
    expect(result.said).toContain(`Could not reach ${origin}`);
    expect(requests).toHaveLength(5);
  });

  const manifest = (change: Partial<NewManifest> = {}): NewManifest => ({
    game: 'horror',
    platform: 'windows',
    channel: 'stable',
    version: '9.0.0',
    required: false,
    minSupported: '1.0.0',
    size: 10,
    notes: 'New',
    sha256: 'ab'.repeat(32),
    issuedAt: NOW,
    expiresAt: new Date('2028-01-01T00:00:00Z'),
    manifestSeq: 500,
    ...change,
  });
  const objectKeyOf = (m: NewManifest) =>
    `builds/${m.game}/${m.platform}/${m.sha256}/${m.game}-${m.version}-${m.platform}.zip`;
  const registration = (change: Partial<NewManifest> = {}, key = signer) => ({
    signed: signManifest(buildManifest(manifest(change)), key),
    objectKey: objectKeyOf(manifest(change)),
  });

  it('signs again with the next number when another founder was first', async () => {
    const seq = (await releases()).at(-1)?.manifest_seq ?? 0;
    before = async ({ method }) => {
      if (method !== 'POST') return;
      before = async () => undefined;
      const rival = manifest({ version: '1.6.1', manifestSeq: seq + 1 });
      const signed = signManifest(buildManifest(rival), signer);
      await registerRelease(
        app,
        {
          ...rival,
          sizeBytes: rival.size,
          objectKey: objectKeyOf(rival),
          manifest: Buffer.from(signed.payload_b64, 'base64'),
          signature: Buffer.from(signed.sig_b64, 'base64'),
          keyId: signed.key_id,
        },
        { founderId: ada, releaseTokenId: randomUUID(), now },
      );
    };
    const result = await publish('1.6.0', build('horror-160.zip').name, {
      answers: [PASSPHRASE, makeToken, PASSPHRASE],
    });
    expect(result.code, result.said).toBe(0);
    // The key was not kept while the build uploaded.
    expect(result.asked).toEqual(['Passphrase:', 'Release token:', 'Passphrase:']);
    expect((await releases()).slice(-2).map((row) => [row.version, row.manifest_seq])).toEqual([
      ['1.6.1', seq + 1],
      ['1.6.0', seq + 2],
    ]);
  });

  it('stops at a release that none of our keys signed: the site may have been taken over', async () => {
    // With this number accepted, no game would ever take another update.
    const forged = manifest({ game: 'szr', manifestSeq: Number.MAX_SAFE_INTEGER - 1 });
    const signed = signManifest(buildManifest(forged), signer);
    await db.sql`
      INSERT INTO releases (game_id, platform, channel, version, manifest_seq, required,
                            min_supported, size_bytes, sha256, object_key, manifest, signature,
                            key_id)
      SELECT id, 'windows', 'stable', '9.0.0', ${forged.manifestSeq}, false, '1.0.0', 10,
             ${forged.sha256}, ${objectKeyOf(forged)}, ${Buffer.from(signed.payload_b64, 'base64')},
             ${randomBytes(384)}, ${signed.key_id}
      FROM games WHERE slug = 'szr'
    `;
    const target = ['--game', 'szr', '--platform', 'windows', '--channel', 'stable'];
    const result = await publish('1.0.0', build('szr.zip').name, { target });
    expect(result).toMatchObject({ code: 1, out: '' });
    expect(result.said).toMatch(/none of our release keys signed/);
    expect(requests.map(({ method }) => method)).toEqual(['GET']);
  });

  it('signs only with a release key that the games know', async () => {
    const licence = await publish('2.0.0', build('horror-200.zip').name, { key: licenceKeyFile });
    expect(licence).toMatchObject({ code: 1 });
    expect(licence.said).toMatch(/is a licence key/);

    const known = keys;
    try {
      keys = loadReleaseKeys({ release: [], licence: [] });
      const unlisted = await publish('2.0.0', 'horror-200.zip');
      expect(unlisted.said).toMatch(/not in packages\/config\/signing-keys\.json/);
      expect(unlisted.code).toBe(1);
    } finally {
      keys = known;
    }
    expect(requests).toEqual([]);
  });

  describe('the routes', () => {
    const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
    const get = (headers: Record<string, string>, query = 'game=horror&platform=windows') =>
      routes().list(new Request(`${origin}/console/api/releases?${query}`, { headers }));
    const post = (headers: Record<string, string>, body: unknown) =>
      routes().register(
        new Request(`${origin}/console/api/releases`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: typeof body === 'string' ? body : JSON.stringify(body),
        }),
      );
    it('take a release token and never a session; the rest of the console the other way round', async () => {
      const cookie = await cookieOf('passkey');
      const token = await makeToken();
      for (const headers of [{ cookie }, {}, bearer('nonsense'), bearer(`${token}A`)]) {
        const refused = await get(headers as Record<string, string>);
        expect(refused.status).toBe(401);
        expect(refused.headers.get('www-authenticate')).toBe('Bearer');
        expect(await code(refused)).toBe('release_token_refused');
        expect((await post(headers as Record<string, string>, registration())).status).toBe(401);
      }
      expect((await get(bearer(token))).status).toBe(200);
      const console_ = consoleRoutes(deps);
      for (const route of [console_.switches, console_.session, routes().makeToken]) {
        const refused = await route(
          new Request(`${origin}/x`, { headers: bearer(token), method: 'POST', body: '{}' }),
        );
        expect(refused.status).toBe(401);
      }
    });

    it('a founder makes a token with a passkey session and a reason, and ends it', async () => {
      const make = (headers: Record<string, string>, body: unknown = { reason: 'Horror 1.0' }) =>
        routes().makeToken(
          new Request(`${origin}/console/api/release-token`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...headers },
            body: JSON.stringify(body),
          }),
        );
      const cookie = await cookieOf('passkey');
      expect((await make({ cookie: await cookieOf('email_code') })).status).toBe(401);
      expect((await make({ cookie }, { reason: '  ' })).status).toBe(400);
      const made = await make({ cookie });
      expect(made.status).toBe(201);
      expect(made.headers.get('cache-control')).toBe('no-store');
      const { token, expiresAt } = (await made.json()) as { token: string; expiresAt: string };
      expect(expiresAt).toBe('2027-05-03T17:00:00.000Z');
      expect((await get(bearer(token))).status).toBe(200);
      now = new Date('2027-05-03T17:00:00Z');
      expect((await get(bearer(token))).status).toBe(401);
      now = NOW;

      const end = () =>
        routes().endToken(
          new Request(`${origin}/console/api/release-token/end`, {
            method: 'POST',
            headers: { cookie },
          }),
        );
      expect(await (await end()).json()).toEqual({ ended: true });
      expect((await get(bearer(token))).status).toBe(401);
      expect(await (await end()).json()).toEqual({ ended: false });
    });

    it('register only what a current release key signed, for the file it names', async () => {
      const token = bearer(await makeToken());
      const count = (await releases()).length;
      const good = registration();
      const { kid, privateKey } = await openKeyFile(licenceKeyFile, PASSPHRASE);
      const flip = (base64: string) => (base64.startsWith('A') ? 'B' : 'A') + base64.slice(1);
      const expired = { expiresAt: new Date(NOW.getTime()), issuedAt: new Date('2026-01-01') };
      for (const [body, status, expected] of [
        [registration({}, new SigningKey(kid, privateKey)), 400, 'manifest_refused'],
        [
          { ...good, signed: { ...good.signed, sig_b64: flip(good.signed.sig_b64) } },
          400,
          'manifest_refused',
        ],
        [
          {
            ...good,
            signed: {
              ...good.signed,
              payload_b64: registration({ version: '9.0.1' }).signed.payload_b64,
            },
          },
          400,
          'manifest_refused',
        ],
        [registration(expired), 400, 'manifest_refused'],
        // Another build's place, a place outside the builds, and a type players cannot open.
        [
          { ...good, objectKey: objectKeyOf(manifest({ sha256: 'cd'.repeat(32) })) },
          400,
          'invalid_request',
        ],
        [{ ...good, objectKey: 'manifests/horror/windows/stable/1.json' }, 400, 'invalid_request'],
        [{ ...good, objectKey: good.objectKey.replace('.zip', '.dmg') }, 400, 'invalid_request'],
        [registration({ game: 'solitaire' }), 404, 'not_found'],
        [registration({ manifestSeq: 1 }), 409, 'sequence_taken'],
        [registration({ version: '1.2.0' }), 409, 'version_taken'],
        [{ signed: good.signed }, 400, 'invalid_request'],
        ['{', 400, 'invalid_request'],
        [{ ...good, objectKey: 'x'.repeat(140_000) }, 413, 'payload_too_large'],
      ] as const) {
        const refused = await post(token, body);
        expect([refused.status, await code(refused)]).toEqual([status, expected]);
      }
      // Whoever finds a former key can sign nothing new with it.
      const known = keys;
      keys = rotatedKeys;
      expect(await code(await post(token, good))).toBe('manifest_refused');
      keys = known;
      expect(await releases()).toHaveLength(count);
      expect((await post(token, good)).status).toBe(201);
      const again = await post(token, good);
      expect([again.status, ((await again.json()) as { repeated: boolean }).repeated]).toEqual([
        200,
        true,
      ]);
      for (const query of [
        '',
        'game=horror',
        'game=horror&platform=linux',
        'game=../x&platform=windows',
      ]) {
        expect((await get(token, query)).status).toBe(400);
      }
      expect((await get(token, 'game=solitaire&platform=windows')).status).toBe(404);
    });

    it('have a limit, before they look at the token', async () => {
      const asked: string[] = [];
      limiter = {
        check: async (route) => {
          asked.push(route);
          return { allowed: false, retryAfterSeconds: 60 };
        },
      };
      const refused = await get(bearer(await makeToken()));
      expect([refused.status, refused.headers.get('retry-after')]).toEqual([429, '60']);
      expect((await post({}, registration())).status).toBe(429);
      expect(asked).toEqual(['console.releases', 'console.releases']);
    });

    it('a request that comes from another site is stopped before it reaches them', async () => {
      const token = await makeToken();
      const send = (headers: Record<string, string>) =>
        fetch(`${origin}/console/api/releases`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...bearer(token), ...headers },
          body: JSON.stringify(registration({ manifestSeq: 700 })),
        });
      for (const headers of [{}, { origin: 'https://evil.example' }]) {
        const refused = await send(headers as Record<string, string>);
        expect([refused.status, await code(refused)]).toEqual([403, 'csrf_refused']);
      }
      expect((await send({ origin })).status).toBe(201);
    });
  });

  describe('publishing in the console (plan 14.2)', () => {
    /** A release of the cozy game, signed and registered; `file` is what the check found. */
    const registered = async (
      change: Partial<NewManifest> = {},
      file: 'checked' | 'unchecked' | 'missing' | 'different' = 'checked',
    ) => {
      const made = manifest({ game: 'cozy', manifestSeq: 1, ...change });
      const signed = signManifest(buildManifest(made), signer);
      const result = await registerRelease(
        app,
        {
          ...made,
          sizeBytes: made.size,
          objectKey: buildObjectKey(made, 'zip'),
          manifest: Buffer.from(signed.payload_b64, 'base64'),
          signature: Buffer.from(signed.sig_b64, 'base64'),
          keyId: signed.key_id,
        },
        { founderId: ada, releaseTokenId: randomUUID(), now },
      );
      if (result.status !== 'registered') throw new Error(result.status);
      if (file === 'checked') await checked(result.id);
      else if (file !== 'unchecked') {
        await db.sql`
          UPDATE releases SET hash_failure = ${file}, hash_failed_at = now() WHERE id = ${result.id}
        `;
      }
      return result.id;
    };
    /** What the worker does once it has read the stored file. */
    const checked = (id: string) =>
      db.sql`UPDATE releases SET hash_verified_at = now() WHERE id = ${id}`;

    const publishing = async (
      id: string,
      body: unknown = { reason: 'Ready for players', replaces: null },
      headers?: Record<string, string>,
    ) =>
      routes().publish(
        new Request(`${origin}/console/api/releases/${id}/publish`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(headers ?? { cookie: await cookieOf('passkey') }),
          },
          body: JSON.stringify(body),
        }),
        id,
      );
    const isPublished = async (id: string) => {
      const [row] = await db.sql<{ published: boolean }[]>`
        SELECT published_at IS NOT NULL AS published FROM releases WHERE id = ${id}
      `;
      return row?.published;
    };
    const audits = (id: string) => db.sql`
      SELECT actor, reason, before, after FROM audit_log
      WHERE action = 'release.publish' AND entity = ${`release:${id}`}
    `;
    const reader = () => ({ keys, now, dates: { locale: 'en-US', timeZone: 'UTC' } });
    /** The release as the page shows it. */
    const shown = async (id: string) => {
      const release = await findRelease(app, id);
      if (!release) throw new Error('no such release');
      return releaseRow(release, reader());
    };

    it('gives the players of stable, playtest or early the build, with the reason on record', async () => {
      for (const channel of ['stable', 'playtest', 'early'] as const) {
        const id = await registered({ channel, required: channel === 'playtest' });
        const target = { game: 'cozy', platform: 'windows', channel } as const;
        expect(await currentRelease(app, target)).toBeNull();
        const done = await publishing(id, { reason: `Out on ${channel}`, replaces: null });
        expect(done.status).toBe(200);
        expect(done.headers.get('cache-control')).toBe('no-store');
        expect(await done.json()).toEqual({ publishedAt: NOW.toISOString(), repeated: false });
        expect(await currentRelease(app, target)).toMatchObject({ id });

        // Asked twice, it says the same, and it is one entry.
        now = new Date(NOW.getTime() + 60_000);
        const again = await publishing(id, { reason: 'Once more', replaces: null });
        now = NOW;
        expect([again.status, await again.json()]).toEqual([
          200,
          { publishedAt: NOW.toISOString(), repeated: true },
        ]);
        const players = { version: '9.0.0', manifestSeq: 1, required: channel === 'playtest' };
        expect(await audits(id)).toEqual([
          {
            actor: `founder:${ada}`,
            reason: `Out on ${channel}`,
            before: { publishedAt: null, players: null },
            after: {
              publishedAt: NOW.toISOString(),
              game: 'cozy',
              platform: 'windows',
              channel,
              sha256: 'ab'.repeat(32),
              players,
            },
          },
        ]);
      }
    });

    it('refuses a manifest that no game would take, whoever registered it', async () => {
      const target = { game: 'cozy', platform: 'macos' } as const;
      const refused = async (id: string) => {
        const response = await publishing(id);
        expect(await isPublished(id)).toBe(false);
        expect(await audits(id)).toEqual([]);
        return [response.status, await code(response)];
      };
      const id = await registered(target);

      // Until the very moment it expires.
      now = new Date('2028-01-01T00:00:00Z');
      expect(await refused(id)).toEqual([409, 'expired']);
      expect((await shown(id)).refused).toBe('expired');
      now = NOW;

      const known = keys;
      keys = rotatedKeys;
      expect(await refused(id)).toEqual([409, 'former_key']);
      expect((await shown(id)).refused).toBe('former_key');
      keys = loadReleaseKeys({ release: [], licence: [] });
      expect(await refused(id)).toEqual([409, 'not_ours']);
      keys = known;

      // Whoever writes to the database by another way still cannot have it published.
      const forged = manifest({ ...target, manifestSeq: 2 });
      const signed = signManifest(buildManifest(forged), signer);
      const [row] = await db.sql<{ id: string }[]>`
        INSERT INTO releases (game_id, platform, channel, version, manifest_seq, required,
                              min_supported, size_bytes, sha256, object_key, manifest, signature,
                              key_id)
        SELECT id, 'macos', 'stable', '9.0.0', 2, false, '1.0.0', 10, ${'cd'.repeat(32)},
               ${objectKeyOf({ ...forged, sha256: 'cd'.repeat(32) })},
               ${Buffer.from(signed.payload_b64, 'base64')},
               ${Buffer.from(signed.sig_b64, 'base64')}, ${signed.key_id}
        FROM games WHERE slug = 'cozy' RETURNING id
      `;
      await checked(row?.id ?? '');
      expect(await refused(row?.id ?? '')).toEqual([409, 'not_ours']);
      expect(await shown(row?.id ?? '')).toMatchObject({ refused: 'not_ours', ends: null });

      expect((await publishing(id)).status).toBe(200);
    });

    it('refuses what the page would have refused, in the same words', async () => {
      const target = { game: 'szr', platform: 'macos', channel: 'playtest' } as const;
      const other = { version: '1.1.0+2', sha256: 'cd'.repeat(32) };
      const faulty = await registered({ ...target, ...other, manifestSeq: 2 });
      const live = await registered({ ...target, version: '1.1.0', manifestSeq: 3 });
      // Nobody has 1.1.0 yet, so another build may still have its name.
      const taken = await registered({ ...target, ...other, channel: 'early', manifestSeq: 4 });
      const refused = async (id: string, replaces: string | null = live) => {
        const response = await publishing(id, { reason: 'Ready', replaces });
        expect(await isPublished(id)).toBe(false);
        const { error } = (await response.json()) as { error: { code: string; message: string } };
        const row = await shown(id);
        return { status: response.status, ...error, row: [row.state, row.refused] };
      };
      for (const file of ['unchecked', 'missing', 'different'] as const) {
        const id = await registered(
          {
            ...target,
            version: '1.0.0',
            manifestSeq: { unchecked: 5, missing: 6, different: 7 }[file],
          },
          file,
        );
        expect(await refused(id, null)).toMatchObject({
          status: 409,
          code: file,
          row: ['waiting', file],
        });
      }
      const waiting = await registered({ ...target, version: '1.2.0', manifestSeq: 8 });
      // The one that was mended keeps no button, whoever was told to publish 1.1.0.
      expect(await refused(faulty, null)).toMatchObject({
        code: 'mended',
        message: 'A later build of 1.1.0+2 is registered, number 3. That one takes its place.',
        row: ['waiting', 'mended'],
      });

      // Another founder publishes while the page is open.
      expect((await publishing(live)).status).toBe(200);
      const stale = await refused(waiting, null);
      expect(stale).toMatchObject({ status: 409, code: 'replaces_another' });
      expect(stale.message).toMatch(/^Players got another release while this page was open/);
      expect((await shown(waiting)).offer?.replaces).toBe(live);

      expect(await refused(taken, null)).toMatchObject({
        code: 'version_taken',
        row: ['waiting', 'version_taken'],
      });
      const next = await registered({ ...target, version: '1.3.0', manifestSeq: 9 });
      expect((await publishing(next, { reason: 'Ready', replaces: live })).status).toBe(200);
      expect(await refused(waiting, next)).toMatchObject({
        code: 'superseded',
        row: ['passed', null],
      });
    });

    it('is for a founder with a passkey session, who gives a reason', async () => {
      const id = await registered({ game: 'szr', platform: 'windows', channel: 'early' });
      for (const headers of [
        {},
        { cookie: await cookieOf('email_code') },
        // `release-cli`'s token registers releases, and does no more.
        { authorization: `Bearer ${await makeToken()}` },
      ] as Record<string, string>[]) {
        expect((await publishing(id, undefined, headers)).status).toBe(401);
      }
      for (const body of [
        {},
        { reason: 'Ready' },
        { reason: '  ', replaces: null },
        { reason: 'Ready', replaces: 'none' },
        { reason: 'two\nlines', replaces: null },
      ]) {
        const refused = await publishing(id, body);
        expect([refused.status, await code(refused)]).toEqual([400, 'invalid_request']);
      }
      for (const unknown of [randomUUID(), 'latest', `${id}0`]) {
        const refused = await publishing(unknown);
        expect([refused.status, await code(refused)]).toEqual([404, 'not_found']);
      }
      const cookie = await cookieOf('passkey');
      const send = (headers: Record<string, string>) =>
        fetch(`${origin}/console/api/releases/${id}/publish`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie, ...headers },
          body: JSON.stringify({ reason: 'Ready', replaces: null }),
        });
      const elsewhere = await send({ origin: 'https://evil.example' });
      expect([elsewhere.status, await code(elsewhere)]).toEqual([403, 'csrf_refused']);
      expect(await isPublished(id)).toBe(false);
      expect((await send({ origin })).status).toBe(200);
    });

    describe('with the commands that the page gives', () => {
      const channel = { game: 'horror', platform: 'macos', channel: 'playtest' } as const;
      const target = ['--game', 'horror', '--platform', 'macos', '--channel', 'playtest'];
      const ofChannel = () => releases('horror', 'macos', 'playtest');
      /** The highest number that a game of the channel has seen. */
      let seq = 0;

      /** Publishes the newest release as the page offers it; returns the title of its dialog. */
      const publishNewest = async () => {
        const id = (await ofChannel()).at(-1)?.id ?? '';
        await checked(id);
        const { offer } = await shown(id);
        const done = await publishing(id, { reason: 'Ready', replaces: offer?.replaces ?? null });
        expect(done.status).toBe(200);
        return offer?.title;
      };
      const liveNow = async () => {
        const row = (await liveReleases(app))
          .map((release) => liveRow(release, reader()))
          .find(({ slug, target: of }) => slug === 'horror' && of === 'macOS, playtest');
        if (!row) throw new Error('players have nothing');
        return row;
      };
      /** Runs the command for a change of what players have, and publishes what comes of it. */
      const change = async (what: LiveChange, keyFolder = 'current') => {
        const [pnpm, tool, ...argv] = releaseCommand(await liveNow(), what, keys.current).split(
          ' ',
        );
        expect([pnpm, tool]).toEqual(['pnpm', 'release-cli']);
        // The folder that holds the key goes in front of its file name, as the dialog says.
        const file = argv.pop() ?? '';
        const result = await type([...argv, join(keyFolder, file)], [PASSPHRASE, makeToken]);
        expect(result.code, result.said).toBe(0);
        const title = await publishNewest();
        const live = await currentRelease(app, channel);
        if (!live) throw new Error('players have nothing');
        // As the games of the channel read it.
        const verdict = acceptManifest(signedOf({ ...live, key_id: live.keyId }), {
          trusted: keys.signing,
          target: channel,
          now,
          lastSeq: seq,
        });
        if (!verdict.ok) throw new Error(verdict.reason);
        seq = verdict.manifest.manifest_seq;
        const { version, required, expires_at } = verdict.manifest;
        return [title, version, required, expires_at.slice(0, 10)];
      };

      it('makes a build required, renews it, goes back, and forward again', async () => {
        const renewing = ['renew', ...target, '--version', '1.0.0', '--key', keyFile];
        const nothing = await type(renewing, [PASSPHRASE, makeToken]);
        expect(nothing).toMatchObject({ code: 1 });
        expect(nothing.said).toMatch(/Players have nothing in playtest yet/);

        for (const version of ['1.0.0', '1.1.0']) {
          const more = ['--min-supported', '1.0.0'];
          const made = await publish(version, build(`mac-${version}.dmg`).name, { target, more });
          expect(made.code, made.said).toBe(0);
          expect(await publishNewest()).toBe(`Publish Horror game ${version}?`);
        }
        now = new Date('2028-04-20T09:00:00Z');
        expect(await liveNow()).toMatchObject({
          ends: { state: 'soon' },
          earlier: [{ version: '1.0.0', formerKey: false }],
        });
        expect(await change({ kind: 'require' })).toEqual([
          'Make Horror game 1.1.0 required?',
          '1.1.0',
          true,
          '2029-04-20',
        ]);
        // It stays required when it is given another year, and that works when the last is over.
        now = new Date('2029-04-21T09:00:00Z');
        expect(await liveNow()).toMatchObject({ ends: { state: 'over' }, required: true });
        expect(await change({ kind: 'renew' })).toEqual([
          'Renew Horror game 1.1.0?',
          '1.1.0',
          true,
          '2030-04-21',
        ]);
        expect(await change({ kind: 'back', to: '1.0.0', required: true })).toEqual([
          'Go back to Horror game 1.0.0?',
          '1.0.0',
          true,
          '2030-04-21',
        ]);
        expect(await change({ kind: 'back', to: '1.1.0', required: false })).toEqual([
          'Publish Horror game 1.1.0?',
          '1.1.0',
          false,
          '2030-04-21',
        ]);
        // All else is as it was the first time.
        const last = verifyManifest(signedOf((await ofChannel()).at(-1) as Row), keys.signing);
        expect(last).toMatchObject({
          manifest: { notes: 'What is new in 1.1.0', min_supported: '1.0.0', size: 200_000 },
        });
      });

      it('signs with the new key what a former one signed, while the list still has that', async () => {
        const known = keys;
        try {
          keys = rotatedKeys;
          expect((await liveNow()).warning).toMatch(/^A former key signed it/);
          expect((await change({ kind: 'renew' }, 'next'))[0]).toBe('Renew Horror game 1.1.0?');
          expect((await liveNow()).warning).toBeNull();

          // Why a former release key is never dropped from the list (docs/key-ceremony.md).
          const { kid, privateKey } = await openKeyFile(nextKeyFile, PASSPHRASE);
          const { publicKey } = new SigningKey(kid, privateKey);
          keys = loadReleaseKeys({
            release: [publicSigningKey(kid, 'current', publicKey)],
            licence: [],
          });
          const stopped = await type(
            ['renew', ...target, '--version', '1.1.0', '--key', nextKeyFile],
            [PASSPHRASE, makeToken],
          );
          expect(stopped).toMatchObject({ code: 1 });
          expect(stopped.said).toMatch(/none of our release keys signed as it stands/);
        } finally {
          keys = known;
        }
      });

      it('gives nobody a build again that is gone from the bucket', async () => {
        const [last] = (await ofChannel()).slice(-1);
        rmSync(inBucket(last?.object_key ?? ''));
        const again = ['renew', ...target, '--version', '1.1.0', '--key', keyFile];
        const gone = await type(again, [PASSPHRASE, makeToken]);
        expect(gone).toMatchObject({ code: 1 });
        expect(gone.said).toMatch(/no longer has the build of 1\.1\.0\. Send your own copy/);
        // It takes the person's own copy, and no other file.
        const wrong = await type(
          [...again, '--build', build('mac-other.dmg').name],
          [PASSPHRASE, makeToken],
        );
        expect(wrong).toMatchObject({ code: 1 });
        expect(wrong.said).toMatch(/is not the build of 1\.1\.0 that players had/);
        const sent = await type([...again, '--build', 'mac-1.1.0.dmg'], [PASSPHRASE, makeToken]);
        expect(sent.code, sent.said).toBe(0);
        const stored = readFileSync(inBucket(last?.object_key ?? ''));
        expect(createHash('sha256').update(stored).digest('hex')).toBe(last?.sha256);
      });
    });

    describe('what the key signs, whatever the console says', () => {
      const [game, platform] = ['szr', 'macos'];
      /** What players of a channel have: these versions, each with a file of its own. */
      const channel = (name: string) => {
        const target = ['--game', game, '--platform', platform, '--channel', name];
        const all = () => releases(game, platform, name);
        const newest = async () => {
          const row = (await all()).at(-1);
          if (!row) throw new Error('nothing is registered');
          return row;
        };
        const signedLast = async () => {
          const verdict = verifyManifest(signedOf(await newest()), keys.signing);
          if (!verdict.ok) throw new Error(verdict.reason);
          return verdict.manifest;
        };
        return {
          all,
          newest,
          signedLast,
          /** Builds, publishes and puts out a version. */
          async out(version: string, more: string[] = [], file = `${name}-${version}.dmg`) {
            if (!existsSync(join(folder, file))) build(file);
            const made = await publish(version, file, { target, more });
            expect(made.code, made.said).toBe(0);
            await goLive((await newest()).id);
            return signedLast();
          },
          publish: (version: string, file: string, more: string[] = []) =>
            publish(version, file, { target, more }),
          back: (to: string, more: string[] = [], confirm?: string) =>
            type(
              ['rollback', ...target, '--to', to, '--key', keyFile, ...more],
              [PASSPHRASE, makeToken],
              confirm,
            ),
          renew: (version: string, more: string[] = [], confirm?: string) =>
            type(
              ['renew', ...target, '--version', version, '--key', keyFile, ...more],
              [PASSPHRASE, makeToken],
              confirm,
            ),
          /** Whether a game of this version may go on under what players have now. */
          plays: async (version: string) => {
            const live = await currentRelease(app, {
              ...{ game: 'szr', platform: 'macos' },
              channel: name as 'stable',
            });
            const verdict = verifyManifest(
              signedOf({ ...(live as NonNullable<typeof live>), key_id: live?.keyId ?? '' }),
              keys.signing,
            );
            if (!verdict.ok) throw new Error(verdict.reason);
            return compareVersions(version, oldestPlaying(verdict.manifest)) >= 0;
          },
        };
      };

      it('a version that had to be replaced stays out after the next release', async () => {
        const stable = channel('stable');
        await stable.out('1.0.0');
        await stable.out('1.1.0', ['--min-supported', '1.0.0']);
        const required = await stable.renew('1.1.0', ['--required']);
        expect(required.code, required.said).toBe(0);
        expect(required.said).toMatch(/Update now {8}yes, everyone \(now no, when they like\)/);
        await goLive((await stable.newest()).id);
        expect(await stable.plays('1.0.0')).toBe(false);
        // The next one is like any other, and nobody thinks of the hole that 1.1.0 closed.
        expect(await stable.out('1.2.0')).toMatchObject({
          required: false,
          min_supported: '1.1.0',
        });
        expect([await stable.plays('1.0.0'), await stable.plays('1.1.0')]).toEqual([false, true]);

        // A release raises the limit, and is taken back: whoever could not play still cannot.
        await stable.out('1.3.0', ['--min-supported', '1.2.0']);
        expect((await stable.back('1.2.0')).code).toBe(0);
        expect((await stable.signedLast()).min_supported).toBe('1.2.0');
        await goLive((await stable.newest()).id);
        expect(await stable.plays('1.1.0')).toBe(false);
        // Unless somebody says so, and then the console repeats it.
        expect((await stable.back('1.3.0', ['--min-supported', '1.0.0'])).code).toBe(0);
        const waiting = (await stable.newest()).id;
        await checked(waiting);
        expect((await shown(waiting)).offer?.says.join(' ')).toMatch(
          /It lets versions from 1\.0\.0 on play again\. Now the oldest is 1\.2\.0\./,
        );
      });

      it('after a required way back it asks which versions may play', async () => {
        const stable = channel('stable');
        await goLive((await stable.newest()).id);
        // 1.3.0 turns out to be the bad one.
        expect((await stable.back('1.2.0', ['--required'])).code).toBe(0);
        await goLive((await stable.newest()).id);
        const stopped = await stable.publish('1.4.0', build('szr-140.dmg').name);
        expect(stopped).toMatchObject({ code: 1, out: '' });
        expect(stopped.said).toMatch(/had to go back to 1\.2\.0 from 1\.3\.0[\s\S]*--required/);
        await stable.out('1.4.0', ['--required'], 'szr-140.dmg');
        expect(await stable.plays('1.3.0')).toBe(false);
      });

      it('one file has one version, and a wrong label can be put right', async () => {
        const early = channel('early');
        await early.out('2.0.0');
        const again = await early.publish('2.0.1', 'early-2.0.0.dmg', ['--required']);
        expect(again).toMatchObject({ code: 1, out: '' });
        expect(again.said).toMatch(/this very file already, as 2\.0\.0\.[\s\S]*--same-file/);
        expect(await early.all()).toHaveLength(1);
        // It was 2.0.1 from the start, and went out under the wrong name.
        await early.publish('2.0.1', 'early-2.0.0.dmg', ['--same-file', '--required']);
        const { id } = await early.newest();
        await checked(id);
        expect((await shown(id)).offer?.says.join(' ')).toMatch(
          /this very file already, as 2\.0\.0\. If the build still calls itself that, nobody/,
        );
        await goLive(id);
        const [live] = (await liveReleases(app)).filter((one) => one.id === id);
        expect(live?.earlier).toEqual([{ version: '2.0.0', keyIds: [signer.kid] }]);
        // And back, if that was the mistake.
        const back = await early.back('2.0.0');
        expect(back.code, back.said).toBe(0);
        expect(await early.signedLast()).toMatchObject({ version: '2.0.0' });
      });

      it('the console alone cannot have an older build signed', async () => {
        const playtest = channel('playtest');
        const old = await playtest.out('0.1.0');
        await playtest.out('0.2.0');
        await playtest.out('0.3.0');
        const stored = () => readdirSync(inBucket('manifests/szr/macos/playtest')).length;
        const files = stored();
        // It lists every release as it is, except that only the oldest one is said to be out. The
        // command on its page goes with that.
        const list = routes().list;
        answers = async (request) => {
          const listing = (await (await list(request)).json()) as ReleaseListing;
          for (const release of listing.releases) {
            if (release.version !== old.version) release.publishedAt = null;
          }
          return Response.json(listing);
        };
        const typed = await playtest.renew('0.1.0', ['--required'], '0.3.0');
        expect(typed).toMatchObject({ code: 1, out: '' });
        expect(typed.said).toMatch(/Players have 0\.1\.0, number 1, .* what the console says/);
        expect(typed.said).toMatch(
          /It is an OLDER version than 0\.3\.0, number 3, .* cannot play until they have gone back/,
        );
        expect(typed.said).toMatch(/That is not 0\.1\.0\. Nothing was signed/);
        expect(requests.map(({ method }) => method)).toEqual(['GET']);
        expect(stored()).toBe(files);
        answers = null;

        // Another founder has published something else than the command is about.
        const stale = await playtest.renew('0.2.0', ['--required']);
        expect(stale).toMatchObject({ code: 1, out: '' });
        expect(stale.said).toMatch(/Players have 0\.3\.0 in playtest now, and not 0\.2\.0/);
      });

      it('counts on from the bucket when the console has lost its last releases', async () => {
        const playtest = channel('playtest');
        const last = (await playtest.newest()).manifest_seq;
        // The database is as it was before the last one, as after a restore.
        await db.sql`DELETE FROM releases WHERE id = ${(await playtest.newest()).id}`;
        // Whoever writes to the bucket cannot use the numbers up.
        const place = inBucket('manifests/szr/macos/playtest');
        writeFileSync(join(place, `900-${'a'.repeat(12)}.json`), '{"payload_b64":"AAAA"}');
        const genuine = readdirSync(place).find((name) => name.startsWith(`${last}-`)) ?? '';
        writeFileSync(join(place, `901-${genuine.slice(-17)}`), readFileSync(join(place, genuine)));

        build('szr-040.dmg');
        const made = await playtest.publish('0.4.0', 'szr-040.dmg');
        expect(made.code, made.said).toBe(0);
        expect(made.said).toMatch(/2 manifests for this channel that none of our release keys/);
        expect(made.said).toMatch(
          new RegExp(
            `signed is 0\\.3\\.0, number ${last}, .*\\nThe console does not know that one`,
          ),
        );
        expect((await playtest.newest()).manifest_seq).toBe(last + 1);
      });

      it('stops at a number that none of ours can have, though a former key signed it', async () => {
        const known = keys;
        const target = ['--game', 'cozy', '--platform', 'macos', '--channel', 'early'];
        try {
          keys = rotatedKeys;
          // With this number accepted, no game would ever take another update.
          const forged = manifest({
            ...{ game: 'cozy', platform: 'macos', channel: 'early' },
            manifestSeq: Number.MAX_SAFE_INTEGER - 1,
          });
          const signed = signManifest(buildManifest(forged), signer);
          const key = manifestObjectKey(
            JSON.parse(buildManifest(forged).toString()) as Parameters<typeof manifestObjectKey>[0],
            signed,
          );
          mkdirSync(dirname(inBucket(key)), { recursive: true });
          writeFileSync(inBucket(key), JSON.stringify(signed));
          const stopped = await publish('1.0.0', build('cozy-100.dmg').name, {
            target,
            key: nextKeyFile,
          });
          expect(stopped).toMatchObject({ code: 1, out: '' });
          expect(stopped.said).toMatch(/number 9007199254740990, and the one before it number 0/);
        } finally {
          keys = known;
        }
      });

      it('goes back behind a change of keys only when it is told to', async () => {
        const known = keys;
        const early = channel('early');
        try {
          keys = rotatedKeys;
          const target = ['--game', game, '--platform', platform, '--channel', 'early'];
          const newer = await publish('3.0.0', build('szr-300.dmg').name, {
            target,
            key: nextKeyFile,
          });
          expect(newer.code, newer.said).toBe(0);
          await goLive((await early.newest()).id);
          const live = (await liveReleases(app)).find(({ version }) => version === '3.0.0');
          if (!live) throw new Error('nothing is live');
          expect(liveRow(live, reader()).earlier).toEqual([
            { version: '2.0.0', formerKey: true },
            { version: '2.0.1', formerKey: true },
          ]);
          const back = (more: string[] = []) =>
            type(
              ['rollback', ...target, '--to', '2.0.0', '--key', nextKeyFile, ...more],
              [PASSPHRASE, makeToken],
            );
          const stopped = await back();
          expect(stopped).toMatchObject({ code: 1, out: '' });
          expect(stopped.said).toContain(`it still takes updates that ${signer.kid} signed`);
          const told = await back(['--trust-former-key']);
          expect(told.code, told.said).toBe(0);
        } finally {
          keys = known;
        }
      });

      it('a stored build that somebody has replaced is sent again from the founder’s own copy', async () => {
        const target = ['--game', 'cozy', '--platform', 'macos', '--channel', 'playtest'];
        for (const version of ['1.0.0', '1.1.0']) {
          const made = await publish(version, build(`cozy-${version}.dmg`).name, { target });
          expect(made.code, made.said).toBe(0);
          await goLive((await releases('cozy', 'macos', 'playtest')).at(-1)?.id ?? '');
        }
        const [first] = await releases('cozy', 'macos', 'playtest');
        const place = inBucket(first?.object_key ?? '');
        const whole = readFileSync(place);
        writeFileSync(place, Buffer.alloc(whole.length));
        const back = (more: string[] = []) =>
          type(
            ['rollback', ...target, '--to', '1.0.0', '--key', keyFile, ...more],
            [PASSPHRASE, makeToken],
          );
        // Its size alone does not show it, so the check of the file has to.
        expect((await back()).code).toBe(0);
        await db.sql`
          UPDATE releases SET hash_failure = 'different', hash_failed_at = now()
          WHERE id = ${(await releases('cozy', 'macos', 'playtest')).at(-1)?.id ?? ''}
        `;
        const stopped = await back();
        expect(stopped).toMatchObject({ code: 1, out: '' });
        expect(stopped.said).toMatch(/another file in place of the build of 1\.0\.0[\s\S]*--build/);
        const sent = await back(['--build', 'cozy-1.0.0.dmg']);
        expect(sent.code, sent.said).toBe(0);
        expect(readFileSync(place)).toEqual(whole);
      });
    });

    it('knows other release keys only on a server of the checks', () => {
      const own = JSON.stringify({
        release: [publicSigningKey(signer.kid, 'current', signer.publicKey)],
        licence: [],
      });
      for (const [appEnv, given, current] of [
        ['development', own, signer.kid],
        ['test', own, signer.kid],
        ['staging', own, loadReleaseKeys().current],
        ['production', own, loadReleaseKeys().current],
        ['development', undefined, loadReleaseKeys().current],
        ['development', '', loadReleaseKeys().current],
      ] as const) {
        expect([appEnv, readReleaseKeys(appEnv, given).current]).toEqual([appEnv, current]);
      }
    });
  });
});
