import { randomUUID } from 'node:crypto';

import { RETENTION_DAYS } from '@sp/config';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { closeUnfinishedSignups, forgetReviewAccounts } from './closing';
import { giveReviewCopy, listReviewCopies, takeBackReviewCopy } from './free-copies';
import { createSessionStore } from './sessions';
import { signInCreator, signInKnown, type PlatformSignIn } from './sign-in';
import { someoneWaits, useMigratedDatabase } from './test-helpers';
import { agreeToTerms } from './terms';

const NOW = new Date('2026-12-24T04:53:00Z');
const ago = (days: number, minutes = 0) =>
  new Date(NOW.getTime() - days * 86_400_000 - minutes * 60_000);

describe('emptying accounts that came to nothing (M1b.47)', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;

  beforeAll(() => {
    app = postgres(db.url, {
      max: 6,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(async () => {
    await app?.end({ timeout: 5 });
  });

  /** Everything in the database that holds one of these words, by table. */
  const holding = async (words: readonly string[]) => {
    const tables = await db.sql<{ name: string }[]>`
      SELECT table_name AS name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1
    `;
    const found: string[] = [];
    for (const { name } of tables) {
      const [row] = await db.sql`
        SELECT 1 FROM ${db.sql(name)} t WHERE EXISTS (
          SELECT FROM unnest(${[...words]}::text[]) word WHERE position(word IN t::text) > 0
        ) LIMIT 1
      `;
      if (row) found.push(name);
    }
    return found;
  };

  let twitchIds = 700_000;
  const twitch = (name: string, now: Date, more: Partial<PlatformSignIn> = {}): PlatformSignIn => {
    twitchIds += 1;
    const id = `${twitchIds}`;
    return {
      ...{ provider: 'twitch', subject: id, email: `${name}@stream.test`, scopes: [] },
      channel: {
        ...{ platform: 'twitch', platformChannelId: id, displayName: `${name} live`, name },
        avatarUrl: 'https://static-cdn.jtvnw.net/user-default-pictures/face.png',
      },
      ...{ lead: null, inviterId: null, signupsOpen: true, now, ...more },
    };
  };
  /** Somebody who signed in on that day; the account is as old as that. */
  const signedInAt = async (person: PlatformSignIn) => {
    const made = await signInCreator(app, person);
    await db.sql`UPDATE creators SET created_at = ${person.now} WHERE id = ${made.creatorId}`;
    return { ...made, person };
  };
  const due = (limit = 100) => ({
    ...{ before: ago(RETENTION_DAYS.unfinishedSignups), now: NOW, limit },
  });
  const account = async (creatorId: string) => {
    const [row] = await db.sql`
      SELECT c.status, u.email, u.deleted_at IS NOT NULL AS gone,
             (SELECT cause FROM creator_closures x WHERE x.creator_id = c.id) AS cause
      FROM creators c JOIN users u ON u.id = c.user_id WHERE c.id = ${creatorId}
    `;
    return row;
  };
  const EMPTY = { status: 'closed', email: null, gone: true, cause: 'unfinished' };

  describe('a sign-up that stopped before the terms', () => {
    it('is emptied 90 days after the last sign-in, and keeps its code and page name', async () => {
      const { creatorId, userId, person, code } = await signedInAt(twitch('stopped', ago(90, 1)));
      const agreed = await signedInAt(twitch('agreed', ago(200)));
      await agreeToTerms(app, {
        ...{ userId: agreed.userId, document: 'creator', version: '1.0', now: ago(200) },
      });
      const back = await signedInAt(twitch('came_back', ago(200)));
      await signInCreator(app, { ...back.person, now: ago(89) });
      const recent = await signedInAt(twitch('recent', ago(89)));
      const held = await signedInAt(twitch('held', ago(200)));
      await db.sql`UPDATE creators SET status = 'suspended' WHERE id = ${held.creatorId}`;

      // What an account gathers while it is open.
      const email = person.email;
      await createSessionStore(app, { clock: () => ago(90) }).signIn({ userId, method: 'twitch' });
      await db.sql`
        INSERT INTO account_sightings (user_id, kind, value_hash, seen_at)
        VALUES (${userId}, 'device', ${'cd'.repeat(32)}, ${ago(1)})
      `;
      const nudge = { recipient: email, creator_id: creatorId, kind: 'service' };
      await db.sql`
        INSERT INTO messages ${db.sql({
          ...{ ...nudge, template_id: 'welcome', idempotency_key: 'welcome:1' },
          ...{ provider_id: 'mail-1', sent_at: ago(90) },
        })}
      `;
      await db.sql`INSERT INTO email_harm VALUES ('mail-1', 'complaint', ${ago(1)})`;
      await db.sql`INSERT INTO dashboard_settings (creator_id) VALUES (${creatorId})`;
      await db.sql`UPDATE creators SET youtube_dropped_at = ${ago(1)} WHERE id = ${creatorId}`;
      await db.sql`
        INSERT INTO overlay_tokens (creator_id, token_hash) VALUES (${creatorId}, ${'ef'.repeat(32)})
      `;
      await db.sql`
        INSERT INTO live_status (creator_id, platform, is_live, since)
        VALUES (${creatorId}, 'twitch', true, ${ago(1)})
      `;
      const words = [email, person.subject, 'stopped live', 'face.png', 'cd'.repeat(32)];

      expect(await closeUnfinishedSignups(app, due())).toBe(1);
      expect(await account(creatorId)).toEqual(EMPTY);
      for (const other of [agreed, back, recent, held]) {
        expect((await account(other.creatorId))?.gone, other.person.email).toBe(false);
      }
      const [kept] = await db.sql`
        SELECT c.handle, c.youtube_dropped_at, cc.code
        FROM creators c JOIN creator_codes cc ON cc.creator_id = c.id
        WHERE c.id = ${creatorId}
      `;
      expect(kept).toEqual({ handle: 'stopped', youtube_dropped_at: null, code });
      // Twitch is still to be told. The worker ends what nobody wants, and then the rows go.
      expect(await holding([...words.slice(0, 3), words[4] ?? ''])).toEqual([
        'eventsub_subscriptions',
      ]);
      const wanted = await db.sql`
        SELECT DISTINCT wanted FROM eventsub_subscriptions WHERE creator_id = ${creatorId}
      `;
      expect([...wanted]).toEqual([{ wanted: false }]);
      expect(await holding([creatorId])).toEqual([
        ...['creator_closures', 'creator_codes', 'creators', 'eventsub_subscriptions'],
        'funnel_events',
      ]);
      expect(await holding([userId])).toEqual(['creators', 'users']);

      // Again changes nothing.
      expect(await closeUnfinishedSignups(app, due())).toBe(0);
    });

    it('is a sign-up like any other when the same person comes back', async () => {
      const first = await signedInAt(twitch('returning', ago(120)));
      expect(await closeUnfinishedSignups(app, due())).toBe(1);

      const again = await signInCreator(app, { ...first.person, now: NOW });
      expect(again).toMatchObject({ newCreator: true, newIdentity: true });
      expect(again.userId).not.toBe(first.userId);
      expect(again.creatorId).not.toBe(first.creatorId);
      // Nobody can take the old code, not even they: a founder can move it to them.
      expect(first.code).toBe('RETURNING');
      expect(again.code).toMatch(/^RETURNING.+/);
      // Their channel is watched again, now for the new account.
      const watched = await db.sql`
        SELECT DISTINCT creator_id, wanted FROM eventsub_subscriptions
        WHERE twitch_user_id = ${first.person.subject}
      `;
      expect([...watched]).toEqual([{ creator_id: again.creatorId, wanted: true }]);
    });

    it('waits while they use the account for something, and leaves what else it is for', async () => {
      const looking = await signedInAt(twitch('looking', ago(120)));
      const sessions = createSessionStore(app, { clock: () => ago(3) });
      const { token } = await sessions.signIn({ userId: looking.userId, method: 'email_code' });
      expect(await closeUnfinishedSignups(app, due())).toBe(0);
      expect((await account(looking.creatorId))?.status).toBe('active');

      // They have a game now, so they keep the account, and no longer the streamer's side of it.
      const [founder] = await db.sql<{ id: string }[]>`
        INSERT INTO users (email, email_normalized) VALUES ('f@us.test', 'f@us.test') RETURNING id
      `;
      await db.sql`INSERT INTO founders (user_id) VALUES (${founder?.id ?? ''})`;
      await giveReviewCopy(
        app,
        { email: 'looking@stream.test', game: 'horror' },
        { founderId: founder?.id ?? '', reason: 'press', now: ago(2) },
      );
      expect(await closeUnfinishedSignups(app, due())).toBe(1);
      expect(await account(looking.creatorId)).toEqual(EMPTY);
      const [user] = await db.sql`
        SELECT email, deleted_at, (SELECT count(*)::int FROM oauth_identities WHERE user_id = u.id) AS n
        FROM users u WHERE id = ${looking.userId}
      `;
      expect(user).toEqual({ email: 'looking@stream.test', deleted_at: null, n: 0 });
      expect(await createSessionStore(app, { clock: () => NOW }).read(token)).not.toBeNull();
      expect(await holding([looking.userId])).toEqual([
        ...['audit_log', 'entitlements', 'sessions', 'users'],
      ]);
      // Signing in with the same Twitch account finds the account by its address, as before.
      const again = await signInCreator(app, { ...looking.person, now: NOW });
      expect(again).toMatchObject({ userId: looking.userId, newCreator: true });
      await db.sql`DELETE FROM sessions`;
    });

    it('is a lead again, whom we leave alone', async () => {
      const lead = async (name: string, reason: string | null) => {
        const email = `${name}@stream.test`;
        const [row] = await db.sql<{ id: string }[]>`
          INSERT INTO leads ${db.sql({
            ...{ email, email_normalized: email, name, mx_ok: true, import_batch_id: randomUUID() },
            ...{ status: 'in_sequence', created_at: ago(130) },
          })} RETURNING id
        `;
        if (reason) {
          await db.sql`
            INSERT INTO suppressions (email_normalized, reason, source)
            VALUES (${email}, ${reason}, 'test')
          `;
        }
        return row?.id ?? '';
      };
      const statuses: Record<string, string> = {};
      const people = [
        ...([['wondering', null]] as const),
        ...([['stopped_us', 'unsubscribe']] as const),
        ...([['bouncing', 'bounce']] as const),
        ...([['annoyed', 'complaint']] as const),
      ];
      const made: { creatorId: string; leadId: string }[] = [];
      for (const [name, reason] of people) {
        const leadId = await lead(name, reason);
        const { creatorId } = await signedInAt(twitch(name, ago(100)));
        made.push({ creatorId, leadId });
      }
      const wrote = made[0];
      await db.sql`
        INSERT INTO inbound_replies ${db.sql({
          ...{ sender: 'wondering@stream.test', creator_id: wrote?.creatorId ?? '' },
          ...{ provider_message_id: 'reply-1', body_encrypted: Buffer.alloc(40, 1) },
          ...{ body_key_version: 1, received_at: ago(95), settled_at: ago(95) },
        })}
      `;
      expect(await closeUnfinishedSignups(app, due())).toBe(4);
      for (const row of await db.sql<{ name: string; status: string }[]>`
        SELECT name, status FROM leads WHERE creator_id IS NULL
      `) {
        statuses[row.name] = row.status;
      }
      expect(statuses).toEqual({
        ...{ wondering: 'engaged', stopped_us: 'unsubscribed' },
        ...{ bouncing: 'bounced', annoyed: 'complained' },
      });
      const [reply] = await db.sql`SELECT creator_id, lead_id FROM inbound_replies`;
      expect(reply).toEqual({ creator_id: null, lead_id: wrote?.leadId });
    });

    it('is left alone when they sign in, or agree, at that moment', async () => {
      const signing = await signedInAt(twitch('signing_in', ago(100)));
      let closing: Promise<number> = Promise.resolve(-1);
      await db.sql.begin(async (tx) => {
        await tx`
          UPDATE oauth_identities SET updated_at = ${NOW} WHERE user_id = ${signing.userId}
        `;
        closing = closeUnfinishedSignups(app, due());
        await someoneWaits(db.sql);
      });
      expect(await closing).toBe(0);
      expect((await account(signing.creatorId))?.status).toBe('active');

      const agreeing = await signedInAt(twitch('agreeing', ago(100)));
      await db.sql.begin(async (tx) => {
        await tx`
          INSERT INTO terms_acceptances (user_id, document, version)
          VALUES (${agreeing.userId}, 'creator', '1.0')
        `;
        closing = closeUnfinishedSignups(app, due());
        await someoneWaits(db.sql);
      });
      expect(await closing).toBe(0);
      expect((await account(agreeing.creatorId))?.status).toBe('active');
    });

    it('that cannot be emptied leaves the others done, and is reported', async () => {
      const broken = await signedInAt(twitch('broken', ago(110)));
      const fine = await signedInAt(twitch('fine_one', ago(100)));
      // Something that nobody thought of still points to one of its rows.
      await db.sql`CREATE TABLE surprise (channel uuid REFERENCES channels (id))`;
      try {
        await db.sql`
          INSERT INTO surprise SELECT id FROM channels WHERE creator_id = ${broken.creatorId}
        `;
        await expect(closeUnfinishedSignups(app, due())).rejects.toThrow(
          '1 unfinished sign-ups failed',
        );
        expect(await account(fine.creatorId)).toEqual(EMPTY);
        // Nothing of the one that failed was changed.
        const [kept] = await db.sql`
          SELECT status, (SELECT count(*)::int FROM oauth_identities WHERE user_id = c.user_id) AS ids
          FROM creators c WHERE id = ${broken.creatorId}
        `;
        expect(kept).toEqual({ status: 'active', ids: 1 });
      } finally {
        await db.sql`DROP TABLE surprise`;
      }
      expect(await closeUnfinishedSignups(app, due())).toBe(1);
    });
  });

  describe('an account made for a review copy', () => {
    let founderId: string;
    beforeAll(async () => {
      const [founder] = await db.sql<{ id: string }[]>`
        INSERT INTO users (email, email_normalized) VALUES ('gives@us.test', 'gives@us.test')
        RETURNING id
      `;
      founderId = founder?.id ?? '';
      await db.sql`INSERT INTO founders (user_id) VALUES (${founderId})`;
    });
    beforeEach(async () => {
      await db.sql`DELETE FROM entitlements`;
      await db.sql`DELETE FROM users WHERE email LIKE '%@press.test'`;
    });
    const give = async (name: string, game = 'horror', at = ago(60)) =>
      giveReviewCopy(
        app,
        { email: `${name}@press.test`, game },
        { founderId, reason: 'a review', now: at },
      );
    const takeBack = (id: string, at: Date) =>
      takeBackReviewCopy(app, id, { founderId, reason: 'a typo', now: at });
    const old = { before: ago(RETENTION_DAYS.reviewAccounts), now: NOW, limit: 100 };
    const people = async () => {
      const rows = await db.sql<{ email: string }[]>`
        SELECT email FROM users WHERE email LIKE '%@press.test' ORDER BY 1
      `;
      return rows.map(({ email }) => email.split('@')[0]);
    };

    it('loses its address 30 days after the copy was taken back', async () => {
      const mistyped = await give('mistyped');
      await takeBack(mistyped.id, ago(30, 1));
      const lately = await give('lately');
      await takeBack(lately.id, ago(29));
      const two = await give('two');
      await takeBack(two.id, ago(40));
      await give('two', 'cozy');
      await give('reviewer');
      expect(await forgetReviewAccounts(app, old)).toBe(1);
      expect(await people()).toEqual(['lately', 'reviewer', 'two']);
      expect(await holding(['mistyped'])).toEqual([]);
      // The founders still see that there was a copy, and that its account is gone.
      const copies = await listReviewCopies(app);
      expect(copies.find(({ id }) => id === mistyped.id)).toMatchObject({
        ...{ email: null, endedAt: ago(30, 1), used: false },
      });
      expect(await forgetReviewAccounts(app, old)).toBe(0);
      // The address can have a copy again, in an account of its own.
      expect((await give('mistyped')).newAccount).toBe(true);
    });

    it('stays while it is for anything else, or somebody is signed in with it', async () => {
      for (const name of ['streams', 'founds', 'signed_in', 'known']) {
        await takeBack((await give(name)).id, ago(45));
      }
      const id = async (name: string) => {
        const [row] = await db.sql<{ id: string }[]>`
          SELECT id FROM users WHERE email = ${`${name}@press.test`}
        `;
        return row?.id ?? '';
      };
      await db.sql`INSERT INTO creators (user_id, handle) VALUES (${await id('streams')}, 'streams')`;
      await db.sql`INSERT INTO founders (user_id) VALUES (${await id('founds')})`;
      const sessions = createSessionStore(app, { clock: () => ago(1) });
      const { session } = await sessions.signIn({
        ...{ userId: await id('signed_in'), method: 'email_code' },
      });
      // Somebody who signed in once has a sign-in ID here, which goes too.
      const person = twitch('known', ago(45), { email: 'known@press.test' });
      expect(await signInKnown(app, person)).toEqual({ userId: await id('known') });

      expect(await forgetReviewAccounts(app, old)).toBe(1);
      expect(await people()).toEqual(['founds', 'signed_in', 'streams']);
      expect(await holding(['known@press.test', person.subject])).toEqual([]);
      await db.sql`UPDATE sessions SET revoked_at = ${NOW} WHERE token_hash = ${session.id}`;
      expect(await forgetReviewAccounts(app, old)).toBe(1);
      expect(await holding(['signed_in'])).toEqual([]);
      await db.sql`DELETE FROM creators WHERE handle = 'streams'`;
      await db.sql`DELETE FROM founders WHERE user_id = ${await id('founds')}`;
    });

    it('is left alone when it gets another copy at that moment', async () => {
      const first = await give('again');
      await takeBack(first.id, ago(45));
      let emptied: Promise<number> = Promise.resolve(-1);
      await db.sql.begin(async (tx) => {
        await tx`
          INSERT INTO entitlements (user_id, game_id, kind)
          SELECT u.id, g.id, 'review' FROM users u, games g
          WHERE u.email = 'again@press.test' AND g.slug = 'cozy'
        `;
        emptied = forgetReviewAccounts(app, old);
        await someoneWaits(db.sql);
      });
      expect(await emptied).toBe(0);
      expect(await people()).toEqual(['again']);
    });
  });
});
