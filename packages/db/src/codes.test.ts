import { CODE_PATTERN, type CodePlatform } from '@sp/domain';
import fc from 'fast-check';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { creatorOf, creatorPageCode, issueCreatorCode, usableCodes } from './codes';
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

  /** A creator, who has agreed to the terms unless `terms` is null. */
  async function creator(terms: string | null = '1.0'): Promise<string> {
    made += 1;
    const email = `creator${made}@example.com`;
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO creators (user_id, handle) VALUES (${user?.id ?? ''}, ${`creator_${made}`}) RETURNING id
    `;
    if (terms) await agree(row?.id ?? '', terms);
    return row?.id ?? '';
  }

  async function agree(creatorId: string, version: string): Promise<void> {
    await db.sql`
      INSERT INTO terms_acceptances (user_id, document, version)
      SELECT user_id, 'creator', ${version} FROM creators WHERE id = ${creatorId}
    `;
  }

  async function makeFounder(): Promise<string> {
    made += 1;
    const email = `founder${made}@example.com`;
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    await db.sql`INSERT INTO founders (user_id) VALUES (${user?.id ?? ''})`;
    return user?.id ?? '';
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
    // A's claim of RACE_NAME is held open, so B's runs into it and must wait for its outcome.
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let claimed: () => void = () => undefined;
    const ready = new Promise<void>((resolve) => {
      claimed = resolve;
    });
    const first = app.begin(async (tx) => {
      await tx`
        INSERT INTO creator_codes (code, creator_id, is_primary) VALUES ('RACE_NAME', ${a}, true)
      `;
      claimed();
      await held;
    });
    await ready;
    const second = issue(b, 'race_name', 'twitch');
    // B is waiting on A's row: it has not finished while A's transaction is open.
    const early = await Promise.race([
      second.then(() => 'finished'),
      new Promise((resolve) => setTimeout(() => resolve('waiting'), 300)),
    ]);
    expect(early).toBe('waiting');
    release();
    await first;
    expect((await second).code).toBe('RACE_NAMET');
  });

  it('records the sign-up for a creator whose first code a founder gave them', async () => {
    const owner = await creator();
    const given = await creator();
    const founder = await makeFounder();
    expect((await issue(owner, 'handed_on', 'twitch')).code).toBe('HANDED_ON');
    const [code] = await db.sql<{ id: string }[]>`
      SELECT id FROM creator_codes WHERE code = 'HANDED_ON'
    `;
    await app.begin(
      (tx) => tx`SELECT reassign_code(${code?.id ?? ''}, ${given}, 'their channel', ${founder})`,
    );
    expect(await issue(given, 'handed_on', 'youtube')).toEqual({
      code: 'HANDED_ON',
      issued: false,
    });
    const events = await db.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM funnel_events
      WHERE subject_id = ${given} AND event = 'creator.code_issued'
    `;
    expect(events[0]?.n).toBe(1);
    await issue(given, 'handed_on', 'youtube');
    const again = await db.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM funnel_events
      WHERE subject_id = ${given} AND event = 'creator.code_issued'
    `;
    expect(again[0]?.n).toBe(1);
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
    const founder = await makeFounder();
    expect((await issue(impostor, '@famous', 'youtube')).code).toBe('FAMOUS');
    expect((await issue(real, 'famous', 'twitch')).code).toBe('FAMOUST');
    const [famous] = await db.sql<{ id: string }[]>`
      SELECT id FROM creator_codes WHERE code = 'FAMOUS'
    `;
    await app.begin(
      (tx) =>
        tx`SELECT reassign_code(${famous?.id ?? ''}, ${real}, 'the real channel', ${founder})`,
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
        // Any Unicode at all: other scripts, accents, emoji, controls.
        fc.string({ unit: 'binary', maxLength: 30 }),
      ),
      { numRuns: 60, seed: 4242 },
    );
    expect(names.some((name) => [...name].some((c) => (c.codePointAt(0) ?? 0) > 0x7f))).toBe(true);
    const issued: string[] = [];
    for (const name of names) {
      const { code } = await issue(await creator(), name, made % 2 ? 'twitch' : 'youtube');
      expect(code).toMatch(CODE_PATTERN);
      issued.push(code.toLowerCase());
    }
    expect(new Set(issued).size).toBe(issued.length);
  });

  describe('a code a buyer can use (plan 6.2)', () => {
    const found = async (...codes: string[]) =>
      (await usableCodes(app, codes)).map(({ code }) => code).sort();

    it('is found however it is written, with whose it is', async () => {
      const id = await creator();
      await issue(id, 'Robin', 'twitch');
      for (const written of ['ROBIN', 'robin', 'RoBiN']) {
        const [code] = await usableCodes(app, [written]);
        expect(code).toEqual({ id: expect.any(String), code: 'ROBIN', creatorId: id });
      }
      expect(await found('ROBI', 'ROBINN', '', "robin' OR true --")).toEqual([]);
      expect(await found()).toEqual([]);
    });

    it('AT-25 is known as a streamer’s own by whose account it is', async () => {
      const id = await creator();
      const [row] = await db.sql<
        { user_id: string }[]
      >`SELECT user_id FROM creators WHERE id = ${id}`;
      expect(await creatorOf(app, row?.user_id ?? '')).toBe(id);
      expect(await creatorOf(app, await makeFounder())).toBeNull();
    });

    it('waits for “I agree” to the Creator Terms, whichever version it was (1.7, 29.9)', async () => {
      const id = await creator(null);
      const { code } = await issue(id, 'Wilma', 'twitch');
      const [row] = await db.sql<
        { handle: string }[]
      >`SELECT handle FROM creators WHERE id = ${id}`;
      const page = async () => (await creatorPageCode(app, row?.handle ?? ''))?.code ?? null;
      expect([await found(code), await page()]).toEqual([[], null]);

      // Someone else's agreement, or theirs to other terms, is not theirs to these.
      await agree(await creator(null), '1.0');
      await db.sql`
        INSERT INTO terms_acceptances (user_id, document, version)
        SELECT user_id, 'buyer', '1.0' FROM creators WHERE id = ${id}
      `;
      expect([await found(code), await page()]).toEqual([[], null]);

      await agree(id, '0.9');
      expect([await found(code), await page()]).toEqual([['WILMA'], 'WILMA']);
    });

    it('includes a streamer’s old code for ever (T8), and several at once', async () => {
      const id = await creator();
      await issue(id, 'Sasha', 'twitch');
      await db.sql`
        INSERT INTO creator_codes (code, creator_id, is_primary) VALUES ('SASHA_OLD', ${id}, false)
      `;
      const other = await creator();
      await issue(other, 'Tove', 'youtube');
      expect(await found('sasha_old', 'TOVE', 'NOBODY')).toEqual(['SASHA_OLD', 'TOVE']);
    });

    it('stops while they are suspended or closed, every code of theirs, and no longer', async () => {
      const id = await creator();
      await issue(id, 'Uma_Plays', 'twitch');
      await db.sql`
        INSERT INTO creator_codes (code, creator_id, is_primary) VALUES ('UMA', ${id}, false)
      `;
      const status = (value: string) =>
        db.sql`UPDATE creators SET status = ${value} WHERE id = ${id}`;
      for (const [value, codes] of [
        ['suspended', []],
        ['paused', ['UMA', 'UMA_PLAYS']],
        ['closed', []],
        ['active', ['UMA', 'UMA_PLAYS']],
      ] as const) {
        await status(value);
        expect(await found('UMA', 'UMA_PLAYS'), value).toEqual(codes);
      }
    });

    it('is their primary one on a streamer’s own page, while they have a page (9.9)', async () => {
      const id = await creator();
      await issue(id, 'Vera', 'twitch');
      await db.sql`
        INSERT INTO creator_codes (code, creator_id, is_primary) VALUES ('VERA_OLD', ${id}, false)
      `;
      const [row] = await db.sql<
        { handle: string }[]
      >`SELECT handle FROM creators WHERE id = ${id}`;
      const handle = row?.handle ?? '';
      const theirs = { id: expect.any(String), code: 'VERA', creatorId: id };
      expect(await creatorPageCode(app, handle)).toEqual(theirs);
      expect(await creatorPageCode(app, 'nobody')).toBeNull();
      for (const [status, code] of [
        ['paused', theirs],
        ['suspended', null],
        ['closed', null],
      ] as const) {
        await db.sql`UPDATE creators SET status = ${status} WHERE id = ${id}`;
        expect(await creatorPageCode(app, handle), status).toEqual(code);
      }
    });
  });
});
