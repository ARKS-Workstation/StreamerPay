import { randomBytes, randomUUID } from 'node:crypto';

import { DOWNLOADS_PER_LICENCE } from '@sp/config';
import {
  createSessionStore,
  migrate,
  publishRelease,
  registerRelease,
  type SessionStore,
} from '@sp/db';
import { SESSION_COOKIE_NAME } from '@sp/domain';
import { buildsStorage } from '@sp/integrations';
import { answerPresignedGet, DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { downloadRoute, type DownloadLink } from './lib/downloads';
import { webLogger } from './lib/log';

const NOW = new Date('2027-06-01T18:00:00.250Z');
const later = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);
const BUCKET_SECRET = 'not-a-real-secret-key-for-the-tests-only';

/** What the library asks for when somebody presses Download, on a real database as the app's role. */
describe('POST /library/downloads (plan 6.5)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  const logged: string[] = [];

  const builds = buildsStorage({
    APP_ENV: 'staging',
    SPACES_ENDPOINT: 'https://ams3.digitaloceanspaces.com',
    BUILDS_BUCKET: 'sp-builds',
    BUILDS_ACCESS_KEY_ID: 'NOTAREALKEYID',
    BUILDS_SECRET_KEY: BUCKET_SECRET,
  });
  const press = async (cookie: string | null, body: object, now = NOW) =>
    downloadRoute(() => ({
      sql: app,
      sessions,
      builds,
      clock: () => now,
      logger: webLogger('info', { write: (line: string) => logged.push(line) }),
    }))(
      new Request('https://streamerpay.example/library/downloads', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(body),
      }),
    );
  /** The status and code of an answer without a link. */
  const refusal = async (answer: Response) => {
    expect(answer.headers.get('cache-control')).toBe('no-store');
    const { error } = (await answer.json()) as { error: { code: string; message: string } };
    return [answer.status, error.code];
  };

  let people = 0;
  /** Somebody who is signed in, and has a creator's copy of the horror game. */
  async function owner() {
    people += 1;
    const email = `owner${people}@example.test`;
    const [made] = await db.sql<{ id: string; user_id: string }[]>`
      WITH person AS (
        INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id)
      INSERT INTO entitlements (user_id, game_id, kind)
      SELECT person.id, games.id, 'creator' FROM person, games WHERE slug = 'horror'
      RETURNING id, user_id
    `;
    const licence = made?.id ?? '';
    const userId = made?.user_id ?? '';
    const { token } = await sessions.signIn({ userId, method: 'twitch', presentedToken: null });
    return {
      cookie: `${SESSION_COOKIE_NAME}=${token}`,
      licence,
      ask: { licence, platform: 'windows', channel: 'stable' },
    };
  }
  const downloads = async (licence: string) => {
    const rows = await db.sql`SELECT 1 FROM downloads WHERE entitlement_id = ${licence}`;
    return rows.length;
  };

  const sha256 = randomBytes(32).toString('hex');
  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    sessions = createSessionStore(app, { clock: () => NOW });
    const now = later(-3600);
    const added = await registerRelease(
      app,
      {
        game: 'horror',
        platform: 'windows',
        channel: 'stable',
        version: '1.2.0',
        manifestSeq: 1,
        required: false,
        minSupported: '1.0.0',
        sizeBytes: 5_368_709_120,
        sha256,
        objectKey: `builds/horror/windows/${sha256}/horror-1.2.0-windows.zip`,
        manifest: Buffer.from('{}'),
        signature: Buffer.from('signature'),
        keyId: 'release-1',
      },
      { founderId: randomUUID(), releaseTokenId: randomUUID(), now },
    );
    if (added.status !== 'registered') throw new Error(added.status);
    await db.sql`UPDATE releases SET hash_verified_at = ${now} WHERE id = ${added.id}`;
    const by = { founderId: randomUUID(), reason: 'Patch day', now };
    expect((await publishRelease(app, { releaseId: added.id, ...by })).status).toBe('published');
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app?.end({ timeout: 5 });
  });

  it('AT-35 gives the owner of a copy a link that stops working after 15 minutes', async () => {
    const { cookie, licence, ask } = await owner();
    logged.length = 0;
    const answer = await press(cookie, ask);
    expect(answer.status).toBe(200);
    expect(answer.headers.get('cache-control')).toBe('no-store');
    const link = (await answer.json()) as DownloadLink;
    expect(link).toEqual({
      url: expect.stringMatching(
        /^https:\/\/sp-builds\.ams3\.cdn\.digitaloceanspaces\.com\/builds\/horror\/windows\//,
      ) as string,
      // Amazon's times have whole seconds.
      lastsSeconds: expect.toSatisfy(
        (seconds: number) => seconds === 900 || seconds === 899,
      ) as number,
      fileName: 'horror-1.2.0-windows.zip',
      version: '1.2.0',
      size: 5_368_709_120,
      sha256,
    });
    const open = (time: string) =>
      answerPresignedGet(link.url, { secretAccessKey: BUCKET_SECRET, now: new Date(time) });
    expect(open('2027-06-01T18:00:00Z')).toBe(200);
    expect(open('2027-06-01T18:14:59Z')).toBe(200);
    expect(open('2027-06-01T18:15:00Z')).toBe(403);
    expect(await downloads(licence)).toBe(1);

    // Whoever has the link can download the build, so the log only says that there was one.
    expect(logged).toHaveLength(1);
    expect(JSON.parse(logged[0] ?? '')).toMatchObject({
      event: 'library.download',
      outcome: 'given',
    });
    expect(logged[0]).not.toMatch(/X-Amz|digitaloceanspaces|horror-1\.2\.0/);
  });

  it('AT-35 refuses with 403 whoever has no licence for it', async () => {
    const mine = await owner();
    const theirs = await owner();
    expect(await refusal(await press(mine.cookie, theirs.ask))).toEqual([403, 'no_licence']);
    const unknown = { ...mine.ask, licence: randomUUID() };
    expect(await refusal(await press(mine.cookie, unknown))).toEqual([403, 'no_licence']);
    const playtest = { ...mine.ask, channel: 'playtest' };
    expect(await refusal(await press(mine.cookie, playtest))).toEqual([403, 'wrong_licence_kind']);

    await db.sql`UPDATE entitlements SET status = 'suspended' WHERE id = ${mine.licence}`;
    expect(await refusal(await press(mine.cookie, mine.ask))).toEqual([403, 'licence_suspended']);
    await db.sql`
      UPDATE entitlements SET status = 'revoked', revoked_at = ${NOW} WHERE id = ${mine.licence}
    `;
    expect(await refusal(await press(mine.cookie, mine.ask))).toEqual([403, 'licence_ended']);
    expect(await downloads(mine.licence)).toBe(0);
    expect(await downloads(theirs.licence)).toBe(0);
  });

  it('answers only a signed-in person who asks as the page does', async () => {
    const { cookie, licence, ask } = await owner();
    expect(await refusal(await press(null, ask))).toEqual([401, 'signed_out']);
    const signedOut = `${SESSION_COOKIE_NAME}=${randomBytes(32).toString('base64url')}`;
    expect(await refusal(await press(signedOut, ask))).toEqual([401, 'signed_out']);
    for (const body of [
      {},
      { ...ask, licence: 'mine' },
      { ...ask, platform: 'linux' },
      { ...ask, channel: 'nightly' },
    ]) {
      expect(await refusal(await press(cookie, body))).toEqual([400, 'invalid_request']);
    }
    // The horror game is not out for the Mac.
    const mac = { ...ask, platform: 'macos' };
    expect(await refusal(await press(cookie, mac))).toEqual([404, 'release_not_found']);
    expect(await downloads(licence)).toBe(0);
  });

  it('gives a copy so many links in some hours, and then says how long to wait', async () => {
    const { cookie, licence, ask } = await owner();
    const { limit, windowSeconds } = DOWNLOADS_PER_LICENCE;
    for (let i = 0; i < limit; i += 1) expect((await press(cookie, ask)).status).toBe(200);
    const answer = await press(cookie, ask, later(3600));
    expect(answer.status).toBe(429);
    expect(answer.headers.get('retry-after')).toBe(String(windowSeconds - 3600));
    expect(await answer.json()).toMatchObject({
      error: {
        code: 'rate_limited',
        message: 'Too many tries. Wait 5 hours, then try again.',
      },
    });
    expect(await downloads(licence)).toBe(limit);
  });
});
