import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { HttpResponse, type HttpRequest } from '@smithy/protocol-http';
import { BUILDS_AT_CDN } from '@sp/config';
import { answerPresigned, answerPresignedGet, type PresignedRequest } from '@sp/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  assertKey,
  backupStorage,
  buildsStorage,
  crashLogsStorage,
  FileChangedError,
  localDirectoryStorage,
  spacesStorage,
  type SpacesConfig,
} from './storage';

// Made-up credentials, assembled at run time so secret scanners do not take them for real ones.
const FAKE_KEY_ID = ['DO00', 'EXAMPLE', 'KEY000000'].join('');
const FAKE_SECRET = ['example', 'secret', 'access', 'key', 'not', 'real'].join('-');

describe('object storage (plan 3.1, 3.9)', () => {
  let root: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'sp-storage-'));
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('accepts only plain relative keys', () => {
    for (const key of ['dumps/20271201T022300Z.dump', 'builds/horror/1.0.3/game.zip', 'a']) {
      expect(() => assertKey(key)).not.toThrow();
    }
    for (const key of [
      '',
      '/abs',
      'a/../b',
      'a//b',
      './a',
      'a/',
      'sp ace',
      'a\\b',
      'x'.repeat(1025),
    ]) {
      expect(() => assertKey(key)).toThrow(/not a valid object key/);
    }
  });

  it('keeps objects in a local directory, files streamed both ways', async () => {
    const storage = localDirectoryStorage(join(root, 'local'));
    await storage.put('dumps/b.json', Buffer.from('{"b":1}'));
    await storage.put('dumps/a.json', Buffer.from('{"a":1}'));
    await storage.put('other/c.txt', Buffer.from('c'));
    const source = join(root, 'big.bin');
    await writeFile(source, Buffer.alloc(300_000, 7));
    await storage.putFile('dumps/c.dump', source);

    expect((await storage.list('dumps/')).map((o) => [o.key, o.size])).toEqual([
      ['dumps/a.json', 7],
      ['dumps/b.json', 7],
      ['dumps/c.dump', 300_000],
    ]);
    expect((await storage.get('dumps/a.json')).toString()).toBe('{"a":1}');
    const copy = join(root, 'copy', 'c.dump');
    await storage.getToFile('dumps/c.dump', copy);
    expect((await readFile(copy)).equals(Buffer.alloc(300_000, 7))).toBe(true);
    await storage.delete('dumps/b.json');
    expect((await storage.list('dumps/b')).length).toBe(0);
    expect(await storage.list('missing/')).toEqual([]);
    await expect(storage.get('../outside')).rejects.toThrow(/not a valid object key/);
  });

  it('keeps a large file in a local directory whole or not at all, and reads it as a stream', async () => {
    const dir = join(root, 'large');
    const storage = localDirectoryStorage(dir);
    const source = join(root, 'large.bin');
    const bytes = Buffer.alloc(300_000, 5);
    await writeFile(source, bytes);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const progress: number[] = [];
    await storage.putLargeFile('builds/a/game.zip', source, {
      sha256,
      onProgress: (arrived) => progress.push(arrived),
    });
    expect(progress.at(-1)).toBe(bytes.length);
    expect(await storage.sizeOf('builds/a/game.zip')).toBe(bytes.length);
    expect(Buffer.concat(await (await storage.read('builds/a/game.zip')).toArray())).toEqual(bytes);
    // Whatever is put in its place has another mark, though it has the same size.
    const file = await storage.fileAt('builds/a/game.zip');
    expect(file).toMatchObject({ size: bytes.length, version: null });
    await utimes(join(dir, 'builds', 'a', 'game.zip'), 1_800_000_000, 1_800_000_000);
    expect((await storage.fileAt('builds/a/game.zip'))?.tag).not.toBe(file?.tag);
    expect(await storage.fileAt('builds/a/other.zip')).toBeNull();

    await expect(
      storage.putLargeFile('builds/b/game.zip', source, { sha256: 'f'.repeat(64) }),
    ).rejects.toThrow(FileChangedError);
    await expect(
      storage.putLargeFile('builds/b/game.zip', source, { sha256, signal: AbortSignal.abort() }),
    ).rejects.toThrow();
    expect(await storage.sizeOf('builds/b/game.zip')).toBeNull();
    expect(await readdir(join(dir, 'builds', 'b'))).toEqual([]);
    await expect(storage.read('builds/b/game.zip')).rejects.toThrow(/ENOENT/);
  });

  it('signs local URLs that expire', async () => {
    let now = new Date('2027-12-01T10:00:00Z');
    const storage = localDirectoryStorage(join(root, 'signed'), {
      baseUrl: 'http://localhost:3000/__storage',
      secret: 'test-secret',
      clock: () => now,
    });
    const url = await storage.presignGet('builds/horror/game.zip', {
      expiresInSeconds: 900,
      downloadName: 'Horror.zip',
    });
    expect(url).toMatch(
      /^http:\/\/localhost:3000\/__storage\/builds\/horror\/game\.zip\?expires=\d+&download=Horror\.zip&signature=/,
    );
    expect(storage.verifyPresigned(url)).toBe(true);
    expect(storage.verifyPresigned(url.replace('horror', 'cozy'))).toBe(false);
    now = new Date('2027-12-01T10:15:01Z');
    expect(storage.verifyPresigned(url)).toBe(false);
    const from = new Date('2027-12-01T10:15:00Z');
    expect(
      storage.verifyPresigned(await storage.presignGet('a', { from, expiresInSeconds: 1 })),
    ).toBe(false);
    expect(
      storage.verifyPresigned(await storage.presignGet('a', { from, expiresInSeconds: 2 })),
    ).toBe(true);
    await expect(storage.presignGet('a', { expiresInSeconds: 8 * 24 * 3600 })).rejects.toThrow(
      /between 1 second and 7 days/,
    );

    const log = { contentLength: 48_213, contentType: 'text/plain' };
    const put = await storage.presignPut('horror/crash.log', {
      ...log,
      from,
      expiresInSeconds: 60,
    });
    expect(put.headers).toEqual({ 'Content-Length': '48213', 'Content-Type': 'text/plain' });
    expect(storage.verifyPresigned(put.url, log)).toBe(true);
    expect(storage.verifyPresigned(put.url, { ...log, contentLength: 48_214 })).toBe(false);
    expect(storage.verifyPresigned(put.url, { ...log, contentType: 'text/html' })).toBe(false);
    expect(storage.verifyPresigned(put.url)).toBe(false);
  });

  describe('Spaces', () => {
    const requests: HttpRequest[] = [];
    let listPage = 0;
    const requestHandler = {
      handle: async (request: HttpRequest) => {
        requests.push(request);
        if (request.method === 'GET' && request.query['list-type'] === '2') {
          listPage += 1;
          const xml =
            listPage === 1
              ? `<?xml version="1.0"?><ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>t2</NextContinuationToken><Contents><Key>dumps/b.json</Key><Size>2</Size><LastModified>2027-12-01T10:00:00.000Z</LastModified></Contents></ListBucketResult>`
              : `<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>dumps/a.json</Key><Size>1</Size><LastModified>2027-12-01T09:00:00.000Z</LastModified></Contents></ListBucketResult>`;
          return {
            response: new HttpResponse({
              statusCode: 200,
              headers: { 'content-type': 'application/xml' },
              body: Readable.from([Buffer.from(xml)]),
            }),
          };
        }
        if (request.method === 'GET') {
          return {
            response: new HttpResponse({
              statusCode: 200,
              headers: { 'content-length': '5' },
              body: Readable.from([Buffer.from('hello')]),
            }),
          };
        }
        return {
          response: new HttpResponse({ statusCode: 200, headers: {}, body: Readable.from([]) }),
        };
      },
    };
    const spaces = (options: Partial<SpacesConfig> = {}) =>
      spacesStorage({
        endpoint: 'https://ams3.digitaloceanspaces.com',
        region: 'us-east-1',
        bucket: 'sp-backups',
        accessKeyId: FAKE_KEY_ID,
        secretAccessKey: FAKE_SECRET,
        requestHandler,
        ...options,
      });

    it('talks to the bucket over its S3 API', async () => {
      const storage = spaces();
      await storage.put('dumps/a.json', Buffer.from('{}'), { contentType: 'application/json' });
      const put = requests.at(-1);
      expect(put?.method).toBe('PUT');
      expect(put?.hostname).toBe('sp-backups.ams3.digitaloceanspaces.com');
      expect(put?.path).toBe('/dumps/a.json');
      expect(put?.headers['content-type']).toBe('application/json');
      expect(put?.headers.authorization).toMatch(
        new RegExp(`^AWS4-HMAC-SHA256 Credential=${FAKE_KEY_ID}/`),
      );

      expect((await storage.get('dumps/a.json')).toString()).toBe('hello');
      expect((await storage.list('dumps/')).map((o) => o.key)).toEqual([
        'dumps/a.json',
        'dumps/b.json',
      ]);
      expect(
        requests.filter((r) => r.query['list-type'] === '2').at(-1)?.query['continuation-token'],
      ).toBe('t2');
      await storage.delete('dumps/a.json');
      expect(requests.at(-1)?.method).toBe('DELETE');
    });

    it('reads an object as a stream, and adds no checksum header the service may not know', async () => {
      const storage = spaces();
      const body = await storage.read('builds/horror/game.zip');
      expect(Buffer.concat(await body.toArray()).toString()).toBe('hello');
      await storage.put('builds/a.json', Buffer.from('{}'));
      const headers = requests.slice(-2).flatMap((request) => Object.keys(request.headers));
      expect(headers.filter((name) => name.includes('checksum'))).toEqual([]);
    });

    it('presigns a GET that expires, without a network call', async () => {
      const before = requests.length;
      const url = new URL(
        await spaces().presignGet('builds/horror/game.zip', {
          expiresInSeconds: 900,
          downloadName: 'Horror "Deluxe".zip',
        }),
      );
      expect(requests.length).toBe(before);
      expect(url.host).toBe('sp-backups.ams3.digitaloceanspaces.com');
      expect(url.pathname).toBe('/builds/horror/game.zip');
      expect(url.searchParams.get('X-Amz-Expires')).toBe('900');
      expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
      expect(url.searchParams.get('response-content-disposition')).toBe(
        `attachment; filename="Horror _Deluxe_.zip"; filename*=UTF-8''Horror%20%22Deluxe%22.zip`,
      );
      // Not a proxy, nor the CDN, may give the file out again later.
      expect(url.searchParams.get('response-cache-control')).toBe('private, no-store');
    });

    it('signs a URL that nobody can make last longer, or lead to another file', async () => {
      const from = new Date('2027-12-01T10:00:00Z');
      const url = await spaces().presignGet('builds/horror/game.zip', {
        from,
        expiresInSeconds: 900,
        downloadName: 'horror (1.3.0).zip',
      });
      const answer = (address: string, seconds: number, secretAccessKey = FAKE_SECRET) =>
        answerPresignedGet(address, {
          secretAccessKey,
          now: new Date(from.getTime() + seconds * 1000),
        });
      expect([0, 899, 900].map((seconds) => answer(url, seconds))).toEqual([200, 200, 403]);
      expect(answer(url.replace('X-Amz-Expires=900', 'X-Amz-Expires=9000'), 0)).toBe(403);
      expect(answer(url.replace('T100000Z', 'T110000Z'), 3600)).toBe(403);
      expect(answer(url.replace('/horror/', '/cozy/'), 0)).toBe(403);
      expect(answer(url.replace('1.3.0', '1.4.0'), 0)).toBe(403);
      expect(answer(url, 0, `${FAKE_SECRET}2`)).toBe(403);
    });

    it('asks for one version of an object, and signs a URL that gives no other', async () => {
      const storage = spaces();
      await storage.fileAt('builds/horror/game.zip', 'v-1');
      await storage.read('builds/horror/game.zip', { version: 'v-1' });
      expect(requests.slice(-2).map(({ method, query }) => [method, query.versionId])).toEqual([
        ['HEAD', 'v-1'],
        ['GET', 'v-1'],
      ]);
      await storage.fileAt('builds/horror/game.zip');
      expect(requests.at(-1)?.query).not.toHaveProperty('versionId');

      const from = new Date('2027-12-01T10:00:00Z');
      const options = { from, expiresInSeconds: 900 };
      const url = await spaces().presignGet('builds/horror/game.zip', {
        ...options,
        version: 'v-1',
      });
      expect(new URL(url).searchParams.get('versionId')).toBe('v-1');
      const answer = (address: string) =>
        answerPresignedGet(address, { secretAccessKey: FAKE_SECRET, now: from });
      expect(answer(url)).toBe(200);
      expect(answer(url.replace('versionId=v-1', 'versionId=v-2'))).toBe(403);
      expect(answer(url.replace('&versionId=v-1', ''))).toBe(403);
    });

    it('signs a URL for sending one private file, of one size and type', async () => {
      const [before, from] = [requests.length, new Date('2027-12-01T10:00:00Z')];
      const { url, headers } = await spaces().presignPut('horror/crash.log', {
        from,
        expiresInSeconds: 900,
        contentLength: 48_213,
        contentType: 'text/plain',
      });
      expect(requests).toHaveLength(before);
      expect(new URL(url).host).toBe('sp-backups.ams3.digitaloceanspaces.com');
      expect(headers).toEqual({
        'Content-Length': '48213',
        'Content-Type': 'text/plain',
        'x-amz-acl': 'private',
      });
      const answer = (change: Partial<PresignedRequest> = {}, seconds = 0) =>
        answerPresigned(
          { method: 'PUT', url, headers, ...change },
          { secretAccessKey: FAKE_SECRET, now: new Date(from.getTime() + seconds * 1000) },
        );
      expect([0, 899, 900].map((seconds) => answer({}, seconds))).toEqual([200, 200, 403]);
      for (const [name, value] of [
        ['Content-Length', '48214'],
        ['Content-Type', 'text/html'],
        ['x-amz-acl', 'public-read'],
        ['x-amz-website-redirect-location', 'https://elsewhere.example'],
      ] as const) {
        expect(answer({ headers: { ...headers, [name]: value } }), name).toBe(403);
      }
      const { 'x-amz-acl': _, ...withoutAcl } = headers;
      expect(answer({ headers: withoutAcl })).toBe(403);
      expect(answer({ url: url.replace('/horror/', '/cozy/') })).toBe(403);
      expect(answer({ method: 'GET' })).toBe(403);
      await expect(
        spaces().presignPut('../crash.log', {
          ...{ expiresInSeconds: 900, contentLength: 1, contentType: 'text/plain' },
        }),
      ).rejects.toThrow('not a valid object key');
    });

    it('moves a URL to the CDN hostname, signed for the bucket’s own (P34)', async () => {
      const from = new Date('2027-12-01T10:00:00Z');
      const options = { from, expiresInSeconds: 900 };
      const own = await spaces().presignGet('builds/horror/game.zip', options);
      const cdn = await spaces({ cdn: true }).presignGet('builds/horror/game.zip', options);
      expect(new URL(cdn).host).toBe('sp-backups.ams3.cdn.digitaloceanspaces.com');
      expect(cdn.replace('.cdn.', '.')).toBe(own);
      expect(answerPresignedGet(cdn, { secretAccessKey: FAKE_SECRET, now: from })).toBe(200);
      // Another S3 service has no such hostname.
      const other = spaces({ cdn: true, endpoint: 'https://s3.example.test' });
      expect(new URL(await other.presignGet('a', options)).host).toBe('sp-backups.s3.example.test');
    });
  });

  it('picks the builds bucket by environment', async () => {
    expect(buildsStorage({ APP_ENV: 'production' })).toBeNull();
    expect(buildsStorage({ APP_ENV: 'staging', LOCAL_STORAGE_DIR: '/tmp/x' })).toBeNull();
    expect(buildsStorage({ APP_ENV: 'development', LOCAL_STORAGE_DIR: '/tmp/x' })?.bucket).toBe(
      '/tmp/x/builds',
    );
    // The bucket's name alone, before anyone has made a key for it.
    expect(buildsStorage({ APP_ENV: 'staging', BUILDS_BUCKET: 'sp-builds' })).toBeNull();
    expect(() =>
      buildsStorage({
        APP_ENV: 'staging',
        BUILDS_BUCKET: 'sp-builds',
        BUILDS_ACCESS_KEY_ID: FAKE_KEY_ID,
      }),
    ).toThrow(/needs SPACES_ENDPOINT/);
    const builds = buildsStorage({
      APP_ENV: 'staging',
      BUILDS_BUCKET: 'sp-builds',
      SPACES_ENDPOINT: 'https://ams3.digitaloceanspaces.com',
      BUILDS_ACCESS_KEY_ID: FAKE_KEY_ID,
      BUILDS_SECRET_KEY: FAKE_SECRET,
    });
    expect(builds?.bucket).toBe('sp-builds');
    // Until the owners sign P34 off, players get the builds at the CDN hostname (plan 3.6).
    expect(BUILDS_AT_CDN).toBe(true);
    const url = await builds?.presignGet('builds/horror/game.zip', { expiresInSeconds: 900 });
    expect(new URL(url ?? '').host).toBe('sp-builds.ams3.cdn.digitaloceanspaces.com');
  });

  it('picks the crash logs bucket by environment', async () => {
    expect(crashLogsStorage({ APP_ENV: 'production', CRASH_LOGS_BUCKET: 'sp-crashes' })).toBeNull();
    expect(crashLogsStorage({ APP_ENV: 'staging', LOCAL_STORAGE_DIR: '/tmp/x' })).toBeNull();
    expect(crashLogsStorage({ APP_ENV: 'development', LOCAL_STORAGE_DIR: '/tmp/x' })?.bucket).toBe(
      '/tmp/x/crash-logs',
    );
    const key = { CRASH_LOGS_ACCESS_KEY_ID: FAKE_KEY_ID, CRASH_LOGS_SECRET_KEY: FAKE_SECRET };
    expect(() => crashLogsStorage({ APP_ENV: 'staging', ...key })).toThrow(/needs SPACES_ENDPOINT/);
    const logs = crashLogsStorage({
      APP_ENV: 'staging',
      CRASH_LOGS_BUCKET: 'sp-crashes',
      SPACES_ENDPOINT: 'https://ams3.digitaloceanspaces.com',
      ...key,
    });
    const put = await logs?.presignPut('horror/crash.log', {
      ...{ expiresInSeconds: 900, contentLength: 1, contentType: 'text/plain' },
    });
    // At the bucket itself: nothing is sent through a CDN.
    expect(new URL(put?.url ?? '').host).toBe('sp-crashes.ams3.digitaloceanspaces.com');
  });

  it('picks the backups target by environment', () => {
    expect(backupStorage({ APP_ENV: 'production' })).toBeNull();
    expect(backupStorage({ APP_ENV: 'production', LOCAL_STORAGE_DIR: '/tmp/x' })).toBeNull();
    expect(backupStorage({ APP_ENV: 'test', LOCAL_STORAGE_DIR: '/tmp/x' })?.bucket).toBe(
      '/tmp/x/backups',
    );
    expect(() => backupStorage({ APP_ENV: 'production', BACKUPS_BUCKET: 'sp-backups' })).toThrow(
      /needs SPACES_ENDPOINT/,
    );
    expect(
      backupStorage({
        APP_ENV: 'production',
        BACKUPS_BUCKET: 'sp-backups',
        SPACES_ENDPOINT: 'https://ams3.digitaloceanspaces.com',
        BACKUPS_ACCESS_KEY_ID: FAKE_KEY_ID,
        BACKUPS_SECRET_KEY: FAKE_SECRET,
      })?.bucket,
    ).toBe('sp-backups');
  });
});
