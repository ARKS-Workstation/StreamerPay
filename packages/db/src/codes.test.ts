import { CODE_PATTERN, type CodePlatform } from '@sp/domain';
import fc from 'fast-check';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { issueCreatorCode } from './codes';
import { useMigratedDatabase } from './test-helpers';

/** Issuing creator codes (plan 9.1 P13, T8) on a real database, as the app role. */
describe('issuing creator codes', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  const NOW = new Date('2027-01-10T12:00:00Z');
  let made = 0;

  beforeAll(async () => {
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  async function creator(): Promise<string> {
    made += 1;
    const email = `creator${made}@example.com`;
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO creators (user_id, handle) VALUES (${user?.id ?? ''}, ${`creator_${made}`}) RETURNING id
    `;
    return row?.id ?? '';
  }

  const issue = (
    creatorId: string,
    channelName: string,
    platform: CodePlatform,
    neutral?: string,
  ) =>
    issueCreatorCode(app, {
      creatorId,
      channelName,
      platform,
      now: NOW,
      ...(neutral ? { neutral } : {}),
    });

  it('gives the channel name, once, as the primary code, and records the sign-up', async () => {
    const id = await creator();
    expect(await issue(id, 'maya_plays', 'twitch')).toEqual({ code: 'MAYA_PLAYS', issued: true });
    expect(await issue(id, 'something_else', 'youtube')).toEqual({
      code: 'MAYA_PLAYS',
      issued: false,
    });
    const codes = await db.sql`SELECT code, is_primary FROM creator_codes WHERE creator_id = ${id}`;
    expect(codes).toEqual([{ code: 'MAYA_PLAYS', is_primary: true }]);
    const events = await db.sql<{ source: string; occurred_at: Date }[]>`
      SELECT source, occurred_at FROM funnel_events
      WHERE subject_id = ${id} AND event = 'creator.code_issued'
    `;
    expect(events).toEqual([{ source: 'sign_up', occurred_at: NOW }]);
  });

  it('adds the platform letter, then a digit, when the name is taken, however written', async () => {
    const twitch = await creator();
    const youtube = await creator();
    const renamed = await creator();
    const another = await creator();
    expect((await issue(twitch, 'Ninja', 'twitch')).code).toBe('NINJA');
    expect((await issue(youtube, '@ninja', 'youtube')).code).toBe('NINJAY');
    expect((await issue(renamed, 'NINJA', 'twitch')).code).toBe('NINJAT');
    expect((await issue(another, 'ninja', 'twitch')).code).toBe('NINJA2');
    // No word list: the name and its variants are used as they are written.
    expect((await issue(await creator(), '@yoshi', 'youtube')).code).toBe('YOSHI');
    expect((await issue(await creator(), 'yoshi', 'twitch')).code).toBe('YOSHIT');
  });

  it('gives two creators asking for one name at once that name and its next variant', async () => {
    const [a, b] = [await creator(), await creator()];
    const results = await Promise.all([
      issue(a, 'race_name', 'twitch'),
      issue(b, 'race_name', 'twitch'),
    ]);
    expect(results.map((r) => r.code).sort()).toEqual(['RACE_NAME', 'RACE_NAMET']);
  });

  it('uses any name the platform accepted, and a neutral code only when none can be written', async () => {
    expect((await issue(await creator(), 'fuck_this', 'twitch', '00042')).code).toBe('FUCK_THIS');
    expect((await issue(await creator(), 'Support', 'youtube', '00043')).code).toBe('SUPPORT');
    expect((await issue(await creator(), '日本語', 'youtube', '00044')).code).toBe('Y00044');
  });

  it('gives a creator one code: a kept one is made primary, not a new one issued', async () => {
    const id = await creator();
    await db.sql`
      INSERT INTO creator_codes (code, creator_id, is_primary) VALUES ('KEPT_CODE', ${id}, false)
    `;
    expect(await issue(id, 'kept_name', 'twitch')).toEqual({ code: 'KEPT_CODE', issued: false });
    const codes = await db.sql`SELECT code, is_primary FROM creator_codes WHERE creator_id = ${id}`;
    expect(codes).toEqual([{ code: 'KEPT_CODE', is_primary: true }]);
  });

  it('after a founder takes a name back, gives a neutral code and counts no second sign-up', async () => {
    const impostor = await creator();
    const real = await creator();
    const founderEmail = `founder${made}@example.com`;
    const [founder] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${founderEmail}, ${founderEmail})
      RETURNING id
    `;
    await db.sql`INSERT INTO founders (user_id) VALUES (${founder?.id ?? ''})`;
    expect((await issue(impostor, '@famous', 'youtube')).code).toBe('FAMOUS');
    expect((await issue(real, 'famous', 'twitch')).code).toBe('FAMOUST');
    const [famous] = await db.sql<{ id: string }[]>`
      SELECT id FROM creator_codes WHERE code = 'FAMOUS'
    `;
    await app.begin(
      (tx) =>
        tx`SELECT reassign_code(${famous?.id ?? ''}, ${real}, 'the real channel', ${founder?.id ?? ''})`,
    );
    // The impostor signs in again: not FAMOUSY, a neutral code; the sign-up was counted already.
    expect(await issue(impostor, '@famous', 'youtube', '00051')).toEqual({
      code: 'Y00051',
      issued: true,
    });
    const [events] = await db.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM funnel_events
      WHERE subject_id = ${impostor} AND event = 'creator.code_issued'
    `;
    expect(events?.n).toBe(1);
  });

  it('issues a code the database accepts for any channel name', async () => {
    const names = fc.sample(
      fc.oneof(
        fc.stringMatching(/^[a-z0-9_]{4,25}$/),
        fc.stringMatching(/^[A-Za-z0-9._-]{3,30}$/),
        fc.string({ maxLength: 30 }),
      ),
      { numRuns: 60, seed: 4242 },
    );
    const issued: string[] = [];
    for (const name of names) {
      const { code } = await issue(await creator(), name, made % 2 ? 'twitch' : 'youtube');
      expect(code).toMatch(CODE_PATTERN);
      issued.push(code.toLowerCase());
    }
    expect(new Set(issued).size).toBe(issued.length);
  });
});
