import { randomUUID } from 'node:crypto';

import { generateKeyEntry, normalizeEmail, parseKeyring } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  closeAccount,
  closeUnfinishedSignups,
  closingChoice,
  emptyClosedCreators,
  emptyDeletedAccounts,
  type ClosingScope,
} from './closing';
import { usableCodes } from './codes';
import { decideQueueItem, openQueueItem } from './founder-queue';
import { endFreeCopies, giveFreeCopies, giveReviewCopy } from './free-copies';
import { hashLeftLeads } from './left-leads';
import { insertEntryGroup, type StoredLedgerLine } from './ledger';
import { queueMessage } from './messages';
import { registerRelease } from './releases';
import { createSessionStore } from './sessions';
import { signInCreator, signInKnown, SignupsClosedError, type PlatformSignIn } from './sign-in';
import { recipientState, unsubscribeAddress } from './suppressions';
import { agreeToTerms } from './terms';
import {
  atOnce,
  payOut,
  seedPaidOrder,
  someoneWaits,
  tablesHolding,
  unsignedRelease,
  useMigratedDatabase,
  type PaidOrderFixture,
} from './test-helpers';

// The database's own clock writes some of the rows, all of which are from before this.
const NOW = new Date(Date.now() + 3_600_000);
const day = (days: number) => new Date(NOW.getTime() + days * 86_400_000);
/** The daily job as it runs so many days after the closing. */
const job = (days: number, limit = 100) => ({ before: day(days - 25), now: day(days), limit });
const HASH = 'ab'.repeat(32);

describe('closing an account because its owner asks (M1b.44)', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  let founderId: string;

  beforeAll(async () => {
    app = postgres(db.url, {
      max: 6,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    founderId = await account('founds', 'us.test');
    await db.sql`INSERT INTO founders (user_id) VALUES (${founderId})`;
  });
  afterAll(async () => {
    await app?.end({ timeout: 5 });
  });

  const holding = (words: readonly string[]) => tablesHolding(db.sql, words);
  const insert = async (table: string, row: Record<string, unknown>) => {
    const [made] = await db.sql<{ id: string }[]>`
      INSERT INTO ${db.sql(table)} ${db.sql(row as Record<string, string>)} RETURNING *
    `;
    return made?.id ?? '';
  };
  const account = (name: string, host = 'player.test') =>
    insert('users', { email: `${name}@${host}`, email_normalized: `${name}@${host}` });

  let twitchIds = 800_000;
  const twitch = (name: string, more: Partial<PlatformSignIn> = {}): PlatformSignIn => {
    twitchIds += 1;
    const id = `${twitchIds}`;
    return {
      ...{ provider: 'twitch', subject: id, email: `${name}@stream.test` },
      scopes: ['user:read:email'],
      channel: {
        ...{ platform: 'twitch', platformChannelId: id, displayName: `${name} live`, name },
        avatarUrl: `https://static-cdn.jtvnw.net/jtv_user_pictures/${name}.png`,
      },
      ...{ lead: null, inviterId: null, signupsOpen: true, now: NOW, ...more },
    };
  };
  /** Somebody who signed in with Twitch and agreed to the terms. */
  const streamer = async (name: string, more: Partial<PlatformSignIn> = {}) => {
    const person = twitch(name, more);
    const made = await signInCreator(app, person);
    await agreeToTerms(app, {
      ...{ userId: made.userId, document: 'creator', version: '1.0', now: NOW },
    });
    await fullTier(made.creatorId);
    return { ...made, person, email: person.email };
  };
  /** The tier with the free copies. It goes with the channel when an account closes. */
  const fullTier = (creatorId: string) =>
    db.sql`UPDATE creators SET tier = 'full' WHERE id = ${creatorId}`;
  const close = (userId: string, scope: ClosingScope = 'account', now = NOW) =>
    closeAccount(app, { userId, scope, now });
  const state = async (creatorId: string) => {
    const [row] = await db.sql`
      SELECT c.status, c.user_id, u.email, u.deleted_at IS NOT NULL AS gone,
             (SELECT x.cause FROM creator_closures x
              WHERE x.creator_id = c.id AND x.reopened_at IS NULL) AS cause
      FROM creators c JOIN users u ON u.id = c.user_id WHERE c.id = ${creatorId}
    `;
    return row;
  };
  const GONE = { status: 'closed', email: null, gone: true, cause: 'asked' };

  /** A copy of the horror game that was activated and played. */
  const played = async (userId: string, copyId?: string) => {
    const [game] = await db.sql<{ id: string }[]>`SELECT id FROM games WHERE slug = 'horror'`;
    const gameId = game?.id ?? '';
    const copy =
      copyId ??
      (await insert('entitlements', { user_id: userId, game_id: gameId, kind: 'review' }));
    const install = { install_id: randomUUID(), platform: 'windows' };
    const entitlement = { entitlement_id: copy };
    const device = await insert('devices', {
      ...{ ...install, ...entitlement, user_id: userId, game_id: gameId, device_name: 'Attic PC' },
    });
    await insert('refresh_tokens', {
      ...{
        id: randomUUID(),
        token_hash: HASH,
        device_id: device,
        issued_at: NOW,
        expires_at: day(90),
      },
    });
    const code = await insert('device_codes', {
      ...{ ...install, game_id: gameId, device_name: 'Attic PC', expires_at: day(1) },
      ...{ user_code: 'BCDFGHJK', device_code_hash: randomUUID().replace(/-/g, '').repeat(2) },
    });
    await db.sql`
      UPDATE device_codes SET status = 'approved', approved_by = ${userId}, approved_at = ${NOW},
        entitlement_id = ${copy} WHERE id = ${code}
    `;
    await db.sql`UPDATE device_codes SET status = 'consumed' WHERE id = ${code}`;
    await insert('licence_tokens', {
      ...{ ...entitlement, install_id: install.install_id, jti: randomUUID(), kid: 'licence-1' },
      expires_at: day(30),
    });
    await insert('play_sessions', {
      ...{
        ...install,
        ...entitlement,
        session_id: randomUUID(),
        version: '1.0.0',
        started_at: NOW,
      },
    });
    await insert('game_events', {
      ...{ ...entitlement, event_id: randomUUID(), type: 'chapter_completed', occurred_at: NOW },
    });
    const [release] = await db.sql<{ id: string }[]>`SELECT id FROM releases LIMIT 1`;
    await insert('downloads', { ...entitlement, release_id: release?.id ?? '' });
    const log = `horror/${randomUUID()}.log`;
    await insert('crash_reports', {
      ...{ ...install, game_id: gameId, version: '1.0.0', signature_hash: HASH },
      log_object_key: log,
    });
    // The licence agreement, accepted in the game.
    await insert('terms_acceptances', {
      ...{ ...entitlement, user_id: userId, install_id: install.install_id },
      ...{ document: 'eula', version: '1.0' },
    });
    return { copy, installId: install.install_id, log };
  };
  beforeAll(async () => {
    const by = { founderId: randomUUID(), releaseTokenId: randomUUID(), now: NOW };
    await registerRelease(app, unsignedRelease(), by);
  });

  /** The lines of a sale of a seeded order, which pays 7.62 and 1.27. */
  const sell = async (f: PaidOrderFixture, referrerId: string | null = f.referrerId) => {
    const availableAt = day(14);
    const group = await db.sql.begin((tx) =>
      insertEntryGroup(tx, {
        ...{ key: `alloc:${f.orderId}`, kind: 'sale', orderId: f.orderId },
        lines: [
          {
            ...{ accountType: 'creator', accountId: f.creatorId, line: 'commission' },
            ...{ amountCents: 762n, availableAt },
          },
          ...(referrerId === null
            ? []
            : [
                {
                  ...{ accountType: 'creator' as const, accountId: referrerId, sourceIndex: 0 },
                  ...{ line: 'referral' as const, amountCents: 127n, availableAt },
                },
              ]),
          {
            ...{ accountType: 'platform', line: 'platform_share', availableAt },
            amountCents: referrerId === null ? 127n : 0n,
          },
          {
            ...{ accountType: 'publisher', accountId: f.publisherId, line: 'publisher_share' },
            ...{ amountCents: 1651n, availableAt },
          },
        ],
      }),
    );
    const line = (name: StoredLedgerLine['line']) =>
      group.entries.find((entry) => entry.line === name)?.id ?? '';
    return { commission: line('commission'), referral: line('referral') };
  };
  const owner = async (creatorId: string) => {
    const [row] = await db.sql<{ id: string }[]>`
      SELECT user_id AS id FROM creators WHERE id = ${creatorId}
    `;
    return row?.id ?? '';
  };
  const address = async (userId: string) => {
    const [row] = await db.sql<{ email: string | null }[]>`
      SELECT email FROM users WHERE id = ${userId}
    `;
    return row?.email;
  };

  describe('the whole account', () => {
    it('deletes everything about a streamer but what the policy keeps (23.2)', async () => {
      const leadId = await insert('leads', {
        ...{
          email: 'maya@form.test',
          email_normalized: 'maya@form.test',
          name: 'Maya from the form',
        },
        ...{ mx_ok: true, import_batch_id: randomUUID(), status: 'engaged' },
        channel_url_hint: 'https://twitch.tv/maya_hint',
      });
      const first = await insert('messages', {
        ...{ recipient: 'maya@form.test', lead_id: leadId, kind: 'sequence', sequence_step: 1 },
        ...{
          template_id: 'e1.a',
          idempotency_key: 'seq:1',
          sent_at: day(-9),
          provider_id: 'mail-1',
        },
      });
      const maya = await streamer('maya', { lead: { leadId, messageId: first } });
      const { userId, creatorId, code, email } = maya;
      const creator = { creator_id: creatorId };
      const sessions = createSessionStore(app, { clock: () => NOW });
      const { session, token } = await sessions.signIn({ userId, method: 'twitch' });
      await giveFreeCopies(app, NOW, userId);
      const [copy] = await db.sql<{ id: string }[]>`
        SELECT e.id FROM entitlements e JOIN games g ON g.id = e.game_id
        WHERE e.user_id = ${userId} AND g.slug = 'horror'
      `;
      const { installId } = await played(userId, copy?.id);
      const tube = `UC${'m'.repeat(22)}`;
      await insert('channels', {
        ...{
          ...creator,
          platform: 'youtube',
          platform_channel_id: tube,
          display_name: 'Maya plays',
        },
        verified_via: 'oauth',
      });
      await insert('websub_subscriptions', { ...creator, channel_id: tube });
      await insert('channel_checks', {
        ...{
          ...creator,
          platform_channel_id: `UC${'n'.repeat(22)}`,
          name: 'mayatwo',
          code: 'SP-7XK9',
        },
        ...{ display_name: 'Maya two', expires_at: day(1) },
      });
      // Being live makes the row with their settings too (streamer-safe mode).
      await insert('live_status', { ...creator, platform: 'twitch', is_live: true, since: NOW });
      const stream = await insert('streams', {
        ...{ ...creator, platform: 'twitch', platform_stream_id: 's1', title: 'Maya goes caving' },
        ...{ started_at: NOW, evidence: {}, platform_channel_id: maya.person.subject },
      });
      await insert('stream_followups', { stream_id: stream, kind: 'recap', due_at: NOW });
      await insert('videos', {
        ...{ ...creator, platform: 'youtube', platform_video_id: 'v1', title: 'Maya finishes it' },
        ...{ evidence: {}, platform_channel_id: tube },
      });
      await insert('overlay_tokens', { ...creator, token_hash: 'cd'.repeat(32), key_version: 1 });
      await insert('overlay_settings', creator);
      await insert('account_sightings', {
        user_id: userId,
        kind: 'device',
        value_hash: 'ef'.repeat(32),
      });

      // What a founder took off the page, how the badge was set, and a sale that it could show.
      await insert('page_takedowns', {
        ...{ ...creator, part: 'picture', reason: 'Maya shows a street sign.' },
        ...{ taken_down_by: founderId, taken_down_at: day(-3) },
      });
      await insert('badge_settings', creator);
      const [horror] = await db.sql<{ id: string }[]>`SELECT id FROM games WHERE slug = 'horror'`;
      await insert('sale_events', { ...creator, game_id: horror?.id ?? '', kind: 'sale' });

      // Mail to them, before and after they had an account: some went, and one waits.
      await insert('message_send_attempts', { message_id: first, started_at: day(-9) });
      await insert('email_harm', {
        provider_id: 'mail-1',
        reason: 'complaint',
        at: day(-8),
      });
      await insert('messages', {
        ...{ ...creator, recipient: email, kind: 'nudge', template_id: 'invite-ask' },
        idempotency_key: `nudge:${creatorId}`,
      });
      // What they wrote: answered, still waiting for an answer, and before we knew who it was from.
      const wrote = (name: string, more: Record<string, unknown>) =>
        insert('inbound_replies', {
          ...{ sender: 'maya@form.test', provider_message_id: name, body_key_version: 1 },
          ...{ body_encrypted: Buffer.alloc(40, 1), received_at: day(-5), ...more },
        });
      const answered = await wrote('answered', { lead_id: leadId, settled_at: day(-4) });
      const waits = await wrote('waits', creator);
      await wrote('a stranger then', { sender: email, settled_at: day(-20) });
      const item = await insert('founder_queue_items', {
        ...{ kind: 'reply', subject: `inbound_reply:${answered}`, status: 'resolved' },
        ...{ resolution: 'answer', resolved_by: founderId, resolved_at: day(-4) },
      });
      await db.sql.begin(async (tx) => {
        const answer = randomUUID();
        await tx`
          INSERT INTO messages ${tx({
            ...{ id: answer, recipient: 'maya@form.test', lead_id: leadId, kind: 'reply' },
            ...{ template_id: 'answer', idempotency_key: 'reply:1' },
            ...{ sent_at: day(-4), provider_id: 'mail-2' },
          })}
        `;
        await tx`
          INSERT INTO reply_answers ${tx({
            ...{ reply_id: answered, queue_item_id: item, message_id: answer, signature: 'Ada' },
            ...{ body_encrypted: Buffer.alloc(40, 1), body_key_version: 1 },
            ...{ sent_by: founderId, created_at: day(-4) },
          })}
        `;
      });
      // What we told them about their account, and the email that carried it.
      const told = await insert('messages', {
        ...{ ...creator, recipient: email, kind: 'service', template_id: 'account.notice' },
        ...{ idempotency_key: 'notice:1', sent_at: day(-6), provider_id: 'mail-3' },
      });
      await insert('account_notices', {
        ...{ ...creator, kind: 'hold', key: 'hold:1', subject: 'A payout waits', message_id: told },
        body: 'We are checking one sale.',
      });
      await insert('provider_events', {
        ...{ provider: 'resend', event_id: 'ev-1', type: 'email.delivered', processed_at: NOW },
        payload: { data: { to: [email] } },
      });
      await insert('support_threads', {
        ...{ buyer_user_id: userId, reference: 'K7Q2MD', topic: 'other', began: 'form' },
      });
      // They turned our emails off once: that is a promise of its own, and it outlives them.
      await unsubscribeAddress(app, email, { source: 'one_click', now: NOW });

      expect(await close(userId)).toBe('account');
      expect(await state(creatorId)).toEqual({ ...GONE, user_id: userId });
      const personal = [
        ...[email, 'maya@form.test', 'Maya from the form', 'maya_hint', 'maya live', 'maya.png'],
        ...['Maya plays', 'Maya two', 'Maya goes', 'Maya finishes', 'Attic PC', installId],
        ...['cd'.repeat(32), 'ef'.repeat(32), session.id, 'Maya shows'],
      ];
      // What we promised about their mail, and a question that a founder has still to answer. That they
      // came from our form and left is written down as it is, until the worker hashes it (0260).
      expect(await holding(personal)).toEqual([
        ...['email_preferences', 'inbound_replies', 'left_leads', 'suppressions'],
      ]);
      expect((await recipientState(app, email)).suppression).toBe('unsubscribe');
      // The sign-in ID stays, so that nobody else can have the account; the worker still has to tell
      // Twitch and YouTube, and then those rows go.
      expect(await holding([maya.person.subject, tube])).toEqual([
        ...['eventsub_subscriptions', 'oauth_identities', 'websub_subscriptions'],
      ]);
      const [identity] = await db.sql`SELECT scopes, user_id FROM oauth_identities
        WHERE provider_subject = ${maya.person.subject}`;
      expect(identity).toEqual({ scopes: [], user_id: userId });
      const wanted = await db.sql`
        SELECT wanted FROM eventsub_subscriptions WHERE creator_id = ${creatorId}
        UNION SELECT wanted FROM websub_subscriptions WHERE creator_id = ${creatorId}
      `;
      expect([...wanted]).toEqual([{ wanted: false }]);
      // Everything that still names the account by its ID.
      expect(await holding([creatorId, userId])).toEqual([
        ...['account_notices', 'creator_closures', 'creator_codes', 'creators', 'entitlements'],
        ...['eventsub_subscriptions', 'funnel_events', 'inbound_replies', 'oauth_identities'],
        ...['terms_acceptances', 'users', 'websub_subscriptions'],
      ]);
      // The notice is our record of what we told them (policy 7.8), without its email.
      const notices = await db.sql`SELECT subject, message_id FROM account_notices`;
      expect([...notices]).toEqual([{ subject: 'A payout waits', message_id: null }]);
      const [ended] = await db.sql`
        SELECT count(*) FILTER (WHERE status = 'revoked')::int AS ended, count(*)::int AS all
        FROM entitlements WHERE user_id = ${userId}
      `;
      expect(ended).toEqual({ ended: 3, all: 3 });
      // The question that nobody has answered yet is still there for a founder.
      const left = await db.sql`SELECT id FROM inbound_replies`;
      expect([...left]).toEqual([{ id: waits }]);

      // Their code and page name are nobody else's, and the code does nothing.
      const [kept] = await db.sql`
        SELECT c.handle, c.tier, k.code FROM creators c JOIN creator_codes k ON k.creator_id = c.id
        WHERE c.id = ${creatorId}
      `;
      expect(kept).toEqual({ handle: 'maya', tier: 'limited', code });
      expect(await usableCodes(app, [String(code)])).toEqual([]);
      expect(await sessions.read(token)).toBeNull();

      // The question goes in the end, whether or not somebody answered it.
      expect(await emptyClosedCreators(app, job(24))).toBe(0);
      expect(await emptyClosedCreators(app, job(25.1))).toBe(1);
      await hashLeftLeads(
        app,
        parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'ACCOUNT_HASH_KEYS'),
      );
      expect(await holding(personal)).toEqual(['email_preferences', 'suppressions']);
      expect(await emptyClosedCreators(app, job(26))).toBe(0);
      expect(await emptyDeletedAccounts(app, job(26))).toBe(0);
    });

    it('is done once, however often and from however many tabs it is asked for', async () => {
      const { userId, creatorId } = await streamer('twice');
      const answers = await Promise.all([close(userId), close(userId), close(userId)]);
      expect(answers).toEqual(['account', 'account', 'account']);
      expect(await state(creatorId)).toEqual({ ...GONE, user_id: userId });
      expect(await close(userId, 'account', day(3))).toBe('account');
      const [closure] = await db.sql`
        SELECT closed_at FROM creator_closures WHERE creator_id = ${creatorId}
      `;
      expect(closure).toEqual({ closed_at: NOW });
      expect(await close(randomUUID())).toBe('account');
    });

    it('changes nothing when it fails half-way', async () => {
      const { userId, creatorId, email } = await streamer('halfway');
      await createSessionStore(app, { clock: () => NOW }).signIn({ userId, method: 'twitch' });
      const before = await holding([creatorId, userId, email]);
      await db.sql`CREATE TABLE surprise (copy uuid REFERENCES sessions (token_hash))`.catch(
        () => null,
      );
      await db.sql`
        CREATE FUNCTION breaks() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'broken'; END $$
      `;
      await db.sql`
        CREATE TRIGGER breaks BEFORE UPDATE OF deleted_at ON users
        FOR EACH ROW EXECUTE FUNCTION breaks()
      `;
      try {
        await expect(close(userId)).rejects.toThrow('broken');
        expect(await holding([creatorId, userId, email])).toEqual(before);
        expect(await state(creatorId)).toMatchObject({ status: 'active', email, cause: null });
      } finally {
        await db.sql`DROP TRIGGER breaks ON users`;
        await db.sql`DROP FUNCTION breaks`;
      }
      expect(await close(userId)).toBe('account');
    });

    it('is refused for a founder, whose account opens the console', async () => {
      const { userId, creatorId } = await streamer('boss');
      await db.sql`INSERT INTO founders (user_id) VALUES (${userId})`;
      expect(await closingChoice(app, userId, NOW)).toEqual({
        ...{ account: false, creator: true, games: false, titles: [], waits: false },
      });
      expect(await close(userId)).toBe('founder');
      expect(await state(creatorId)).toMatchObject({ status: 'active', gone: false });
      // Their streamer's side alone can go.
      expect(await close(userId, 'creator')).toBe('creator');
      const after = await state(creatorId);
      expect(after).toEqual({ ...GONE, user_id: expect.any(String) });
      expect(after?.user_id).not.toBe(userId);
      expect(await address(userId)).toBe('boss@stream.test');
    });
  });

  describe('the streamer’s account alone (Creator Terms 30.8)', () => {
    it('leaves the person their games, and takes the rest off them', async () => {
      const kim = await streamer('kim');
      const { userId, creatorId, email } = kim;
      await giveFreeCopies(app, NOW, userId);
      const { copy, installId, log } = await played(userId);
      expect(await closingChoice(app, userId, NOW)).toEqual({
        ...{ account: true, creator: true, games: true, waits: false },
        titles: ['Horror game'],
      });
      const sessions = createSessionStore(app, { clock: () => NOW });
      const { token } = await sessions.signIn({ userId, method: 'twitch' });

      expect(await close(userId, 'creator')).toBe('creator');
      const after = await state(creatorId);
      const nobody = String(after?.user_id);
      expect(after).toEqual({ ...GONE, user_id: nobody });
      expect(nobody).not.toBe(userId);
      // The game, its device and the address are still theirs. Their session ended.
      expect(await holding([installId])).toEqual([
        ...['crash_reports', 'device_codes', 'devices', 'licence_tokens', 'play_sessions'],
        'terms_acceptances',
      ]);
      expect(await holding([email])).toEqual(['users']);
      expect(await holding(['kim live', 'kim.png'])).toEqual([]);
      expect(await sessions.read(token)).toBeNull();
      // The free copies end with the job that watches over them; the one that is theirs does not.
      await endFreeCopies(app, NOW);
      const copies = await db.sql`
        SELECT id FROM entitlements WHERE user_id = ${userId} AND status = 'active'
      `;
      expect([...copies]).toEqual([{ id: copy }]);
      // What they agreed to as a streamer went with that account, and the sign-in ID.
      const [moved] = await db.sql`
        SELECT (SELECT count(*)::int FROM terms_acceptances WHERE user_id = ${nobody}) AS agreed,
               (SELECT count(*)::int FROM terms_acceptances
                WHERE user_id = ${userId} AND document = 'creator') AS left,
               (SELECT user_id FROM oauth_identities WHERE provider_subject = ${kim.person.subject})
                 AS signs_in
      `;
      expect(moved).toEqual({ agreed: 1, left: 0, signs_in: nobody });

      // By another way to sign in, they are who they were, without a streamer's account.
      expect(await signInKnown(app, twitch('kim_google', { email }))).toEqual({ userId });
      expect(await close(userId, 'creator')).toBe('creator');
      expect(await address(userId)).toBe(email);

      // Later they delete the rest.
      expect(await closingChoice(app, userId, NOW)).toMatchObject({ account: true, waits: false });
      expect(await close(userId)).toBe('account');
      expect(await holding([email, installId])).toEqual([]);
      // Nothing leads to the log of their crash any more, except for the job that deletes it.
      expect(await holding([log])).toEqual(['forgotten_crash_logs']);
    });

    it('is the whole account for somebody who has nothing else here', async () => {
      const { userId, creatorId } = await streamer('only_streams');
      await giveFreeCopies(app, NOW, userId);
      expect(await closingChoice(app, userId, NOW)).toEqual({
        ...{ account: true, creator: false, games: false, titles: [], waits: false },
      });
      expect(await close(userId, 'creator')).toBe('account');
      expect(await state(creatorId)).toEqual({ ...GONE, user_id: userId });
    });
  });

  describe('money that is on its way (policy 23.1)', () => {
    const addressAfter = async (userId: string, days: number) => {
      await emptyDeletedAccounts(app, job(days));
      return address(userId);
    };

    it('keeps the address until 25 days after the last payout', async () => {
      const f = await seedPaidOrder(db.sql, 'waiting');
      const userId = await owner(f.creatorId);
      // Paid by the buyer, and not in the ledger yet.
      expect((await closingChoice(app, userId, NOW)).waits).toBe(true);
      const { commission } = await sell(f);
      expect((await closingChoice(app, userId, NOW)).waits).toBe(true);
      expect(await close(userId)).toBe('account');
      expect(await addressAfter(userId, 100)).toBe('waiting_s@example.com');
      await payOut(db.sql, f.creatorId, [commission]);
      expect(await addressAfter(userId, 24)).toBe('waiting_s@example.com');
      expect(await addressAfter(userId, 25.1)).toBeNull();
      expect(await holding(['waiting_s@example.com'])).toEqual([]);
    });

    it('also for the share of a sale by somebody they invited', async () => {
      const f = await seedPaidOrder(db.sql, 'invited');
      const inviter = await owner(f.referrerId);
      expect(await close(inviter)).toBe('account');
      expect(await addressAfter(inviter, 1)).toBe('invited_r@example.com');
      // The checkout started before they left, so the share is theirs.
      const { referral } = await sell(f);
      expect(await addressAfter(inviter, 100)).toBe('invited_r@example.com');
      await payOut(db.sql, f.referrerId, [referral]);
      expect(await addressAfter(inviter, 26)).toBeNull();
    });

    it('while a refund of a sale may still change it, and not for an order after they left', async () => {
      const f = await seedPaidOrder(db.sql, 'refunding');
      const userId = await owner(f.creatorId);
      const { commission } = await sell(f);
      await payOut(db.sql, f.creatorId, [commission]);
      const refund = await insert('refunds', {
        ...{ order_id: f.orderId, amount_cents: 2699, path: 'review', status: 'requested' },
      });
      expect(await close(userId)).toBe('account');
      expect(await addressAfter(userId, 60)).toBe('refunding_s@example.com');
      await db.sql`UPDATE refunds SET status = 'declined' WHERE id = ${refund}`;
      // An order that was opened with their old code later has nothing to do with them.
      const late = await seedPaidOrder(db.sql, 'too_late', { codeOf: f });
      await db.sql`UPDATE orders SET created_at = ${day(2)} WHERE id = ${late.orderId}`;
      expect(await addressAfter(userId, 60)).toBeNull();
    });

    it('keeps a buyer’s address and the game while a refund or dispute is open', async () => {
      const f = await seedPaidOrder(db.sql, 'buys');
      await sell(f);
      const [order] = await db.sql<{ buyer: string }[]>`
        SELECT buyer_user_id AS buyer FROM orders WHERE id = ${f.orderId}
      `;
      const buyer = order?.buyer ?? '';
      const [game] = await db.sql<{ id: string }[]>`SELECT id FROM games WHERE slug = 'horror'`;
      const bought = await insert('entitlements', {
        ...{ user_id: buyer, game_id: game?.id ?? '', kind: 'purchase', order_id: f.orderId },
      });
      const { installId } = await played(buyer, bought);
      await insert('support_threads', {
        ...{ buyer_user_id: buyer, order_id: f.orderId, reference: 'K7Q2MF' },
        ...{ topic: 'refunds', began: 'form' },
      });
      await db.sql`UPDATE orders SET status = 'disputed' WHERE id = ${f.orderId}`;
      expect(await closingChoice(app, buyer, NOW)).toEqual({
        ...{ account: true, creator: true, games: true, waits: true },
        titles: ['Horror game'],
      });
      expect(await close(buyer)).toBe('account');
      expect(await addressAfter(buyer, 1)).toBe('buys@buyer.test');
      const theirs = [
        ...['crash_reports', 'device_codes', 'devices', 'licence_tokens', 'play_sessions'],
        'terms_acceptances',
      ];
      expect(await holding([installId])).toEqual(theirs);
      expect(await holding([buyer])).toContain('support_threads');
      const [copy] = await db.sql`SELECT status FROM entitlements WHERE id = ${bought}`;
      expect(copy).toEqual({ status: 'revoked' });

      await db.sql`UPDATE orders SET status = 'dispute_lost' WHERE id = ${f.orderId}`;
      expect(await addressAfter(buyer, 2)).toBeNull();
      expect(await holding([installId, 'buys@buyer.test'])).toEqual([]);
      expect(await holding([buyer])).toEqual([
        ...['entitlements', 'orders', 'terms_acceptances', 'users'],
      ]);
      expect(await emptyDeletedAccounts(app, job(3))).toBe(0);
    });

    /** A buyer of a game that is in the ledger, who has played it. */
    const buys = async (name: string) => {
      const f = await seedPaidOrder(db.sql, name);
      await sell(f);
      const [order] = await db.sql<{ buyer: string; game: string }[]>`
        SELECT buyer_user_id AS buyer, game_id AS game FROM orders WHERE id = ${f.orderId}
      `;
      const { buyer = '', game = '' } = order ?? {};
      const bought = await insert('entitlements', {
        ...{ user_id: buyer, game_id: game, kind: 'purchase', order_id: f.orderId },
      });
      const { installId } = await played(buyer, bought);
      return { orderId: f.orderId, buyer, installId, email: `${name}@buyer.test` };
    };
    const RECORDS = [
      ...['crash_reports', 'device_codes', 'devices', 'licence_tokens', 'play_sessions'],
      'terms_acceptances',
    ];

    it('keeps the address of a buyer whose refund came back, until a founder has decided (9.6)', async () => {
      const { orderId, buyer, installId, email } = await buys('sent_back');
      const refund = await insert('refunds', {
        ...{ order_id: orderId, amount_cents: 2699, path: 'review', status: 'failed' },
      });
      const { id: item } = await openQueueItem(app, {
        ...{ kind: 'failed_refund', subject: `refund:${refund}`, now: NOW },
        evidence: {
          ...{ order_id: orderId, game: 'Horror game', cause: 'asked', why: null },
          ...{ amount_cents: 2699, total_cents: 2699, failed_at: NOW.toISOString() },
        },
      });
      expect(await close(buyer)).toBe('account');
      expect(await addressAfter(buyer, 60)).toBe(email);
      await decideQueueItem(app, item, {
        ...{ founderId, decision: 'leave', reason: 'They gave the game to a friend', now: day(60) },
      });
      expect(await addressAfter(buyer, 60)).toBeNull();
      expect(await holding([installId, email])).toEqual([]);
    });

    it('and of one who got a refund for 25 days, since their bank can still send it back', async () => {
      const { orderId, buyer, installId, email } = await buys('gets_it_back');
      await insert('refunds', {
        ...{ order_id: orderId, amount_cents: 2699, path: 'review', status: 'succeeded' },
        ...{ created_at: day(-9), updated_at: day(-2) },
      });
      await db.sql`UPDATE orders SET status = 'refunded' WHERE id = ${orderId}`;
      expect((await closingChoice(app, buyer, NOW)).waits).toBe(true);
      expect(await close(buyer)).toBe('account');
      // That is all that we need for it: how they played is nobody's business any more.
      expect(await holding([installId])).toEqual([]);
      expect(await addressAfter(buyer, 22.9)).toBe(email);
      expect(await addressAfter(buyer, 23.1)).toBeNull();
    });

    it('and how a buyer played while their bank only asks, for it may take the money yet (6.7)', async () => {
      const { orderId, buyer, installId, email } = await buys('bank_asks');
      const dispute = await insert('disputes', {
        ...{ order_id: orderId, stripe_dispute_id: 'du_asks', status: 'warning_under_review' },
        amount_cents: 2699,
      });
      expect(await close(buyer)).toBe('account');
      expect(await addressAfter(buyer, 60)).toBe(email);
      expect(await holding([installId])).toEqual(RECORDS);
      await db.sql`UPDATE disputes SET status = 'warning_closed' WHERE id = ${dispute}`;
      expect(await addressAfter(buyer, 61)).toBeNull();
      expect(await holding([installId, email])).toEqual([]);
    });

    it('writes to a buyer about an open order, and deletes those emails when it is settled', async () => {
      const queue = { send: async () => 'job' };
      const mail = (orderId: string, name: string, templateId: string) => ({
        ...{ kind: 'receipt' as const, recipient: `${name}@buyer.test`, templateId, orderId },
        ...{ idempotencyKey: `${templateId}:${orderId}`, requestId: 'request' },
      });
      const write = (...args: Parameters<typeof mail>) =>
        app.begin((tx) => queueMessage(tx, queue, mail(...args)));
      const sent = (id: string) => app`UPDATE messages SET sent_at = ${NOW} WHERE id = ${id}`;
      const about = async (orderId: string) =>
        (await db.sql`SELECT template_id FROM messages WHERE order_id = ${orderId} ORDER BY 1`).map(
          (row) => String(row.template_id),
        );
      const buyerOf = async (orderId: string) => {
        const [row] = await db.sql<{ id: string }[]>`
          SELECT buyer_user_id AS id FROM orders WHERE id = ${orderId}
        `;
        return row?.id ?? '';
      };

      const settled = await seedPaidOrder(db.sql, 'settled');
      await sell(settled);
      const other = await seedPaidOrder(db.sql, 'stays');
      await sell(other);
      for (const [f, name] of [
        [settled, 'settled'],
        [other, 'stays'],
      ] as const) {
        await sent((await write(f.orderId, name, 'receipt')).id);
      }
      expect(await close(await buyerOf(settled.orderId))).toBe('account');
      expect(await about(settled.orderId)).toEqual([]);
      expect(await about(other.orderId)).toEqual(['receipt']);
      expect(await holding(['settled@buyer.test'])).toEqual([]);

      const f = await seedPaidOrder(db.sql, 'refunded');
      await sell(f);
      const buyer = await buyerOf(f.orderId);
      await sent((await write(f.orderId, 'refunded', 'receipt')).id);
      const refund = await insert('refunds', {
        ...{ order_id: f.orderId, amount_cents: 2699, path: 'review', status: 'requested' },
      });
      expect(await close(buyer)).toBe('account');
      const { id: answer } = await write(f.orderId, 'refunded', 'refund_declined');
      await emptyDeletedAccounts(app, job(1));
      expect(await about(f.orderId)).toEqual(['receipt', 'refund_declined']);

      // The answer has not gone out as the order is settled: it can still go, and then it goes too.
      await db.sql`UPDATE refunds SET status = 'declined' WHERE id = ${refund}`;
      expect(await addressAfter(buyer, 2)).toBeNull();
      expect(await about(f.orderId)).toEqual(['refund_declined']);
      expect(await emptyDeletedAccounts(app, job(3))).toBe(0);
      await sent(answer);
      expect(await emptyDeletedAccounts(app, job(4))).toBe(1);
      expect(await holding(['refunded@buyer.test'])).toEqual([]);
    });
  });

  describe('at the same moment', () => {
    it('as they sign in: one waits for the other, and the account is closed in the end', async () => {
      const jo = await streamer('jo');
      const sessions = createSessionStore(app, { clock: () => NOW });
      let closing: Promise<unknown> = Promise.resolve();
      await db.sql.begin(async (tx) => {
        await tx`
          SELECT FROM oauth_identities WHERE provider_subject = ${jo.person.subject} FOR UPDATE
        `;
        closing = close(jo.userId);
        await someoneWaits(db.sql);
        await tx`
          INSERT INTO sessions (token_hash, user_id, method, idle_expires_at, absolute_expires_at)
          VALUES (${HASH}, ${jo.userId}, 'twitch', ${day(30)}, ${day(30)})
        `;
      });
      expect(await closing).toBe('account');
      expect(await holding([HASH])).not.toContain('sessions');
      // One that had read the account a moment before may have saved the channel again.
      const mo = await streamer('mo');
      await close(mo.userId);
      await insert('channels', {
        ...{ creator_id: mo.creatorId, platform: 'twitch', platform_channel_id: '900001' },
        ...{ display_name: 'mo live', verified_via: 'oauth' },
      });
      expect(await emptyClosedCreators(app, job(1))).toBe(1);
      expect(await holding(['mo live'])).toEqual([]);
      await expect(sessions.signIn({ userId: mo.userId, method: 'twitch' })).rejects.toThrow();
    });

    it('as they are given the games: nobody waits for ever, and the copies end', async () => {
      const { userId, creatorId } = await streamer('given');
      let closing: Promise<unknown> = Promise.resolve();
      await app.begin(async (tx) => {
        await tx`SELECT FROM creators WHERE id = ${creatorId} FOR SHARE`;
        closing = close(userId);
        await someoneWaits(db.sql);
        expect((await giveFreeCopies(tx, NOW, userId)).creator).toBe(3);
      });
      expect(await closing).toBe('account');
      const statuses = await db.sql`
        SELECT DISTINCT status FROM entitlements WHERE user_id = ${userId}
      `;
      expect([...statuses]).toEqual([{ status: 'revoked' }]);
    });

    it('as a game is activated: the device goes with the rest', async () => {
      const { userId } = await streamer('activates');
      const { id: copy } = await giveReviewCopy(
        app,
        { email: 'activates@stream.test', game: 'cozy' },
        { founderId, reason: 'a review', now: NOW },
      );
      let closing: Promise<unknown> = Promise.resolve();
      const installId = randomUUID();
      await app.begin(async (tx) => {
        await tx`SELECT FROM entitlements WHERE id = ${copy} FOR NO KEY UPDATE`;
        closing = close(userId);
        await someoneWaits(db.sql);
        await tx`
          INSERT INTO devices (install_id, user_id, game_id, entitlement_id, platform, device_name)
          SELECT ${installId}, ${userId}, game_id, id, 'windows', 'New PC' FROM entitlements
          WHERE id = ${copy}
        `;
      });
      expect(await closing).toBe('account');
      expect(await holding([installId])).toEqual([]);
    });
  });

  describe('what comes of an account after it was closed', () => {
    it('goes when it is 25 days old, and an open account keeps everything', async () => {
      const gone = await streamer('gone_since');
      const open = await streamer('still_here');
      await close(gone.userId);
      const mail = (creatorId: string, recipient: string, more: Record<string, unknown>) =>
        insert('messages', {
          ...{ recipient, creator_id: creatorId, kind: 'service', template_id: 'payout-paid' },
          ...{ idempotency_key: `late:${randomUUID()}`, ...more },
        });
      // A payout notice that went out 3 days later, one that was given up, and one that waits.
      await mail(gone.creatorId, gone.email, { sent_at: day(3), provider_id: 'late-1' });
      const ended = { cancelled_at: day(3), cancel_reason: 'refused' };
      await mail(gone.creatorId, gone.email, ended);
      const waits = await mail(gone.creatorId, gone.email, {});
      await mail(open.creatorId, open.email, { sent_at: day(-300), provider_id: 'old-1' });
      // Written in the very moment of the closing, and a sale that cleared after it.
      await insert('dashboard_settings', { creator_id: gone.creatorId });
      await insert('account_sightings', { user_id: gone.userId, kind: 'device', value_hash: HASH });
      const [game] = await db.sql<{ id: string }[]>`SELECT id FROM games WHERE slug = 'horror'`;
      const sale = { creator_id: gone.creatorId, game_id: game?.id ?? '', kind: 'sale' };
      await insert('sale_events', sale);

      expect(await emptyClosedCreators(app, job(27))).toBeGreaterThan(0);
      expect(await holding([HASH])).not.toContain('account_sightings');
      const still = await holding([gone.creatorId]);
      expect(still).not.toContain('dashboard_settings');
      expect(still).not.toContain('sale_events');
      const left = async () => {
        const rows = await db.sql<{ id: string }[]>`
          SELECT id FROM messages WHERE creator_id = ${gone.creatorId}
        `;
        return rows.length;
      };
      expect(await left()).toBe(3);
      expect(await emptyClosedCreators(app, job(28.1))).toBe(1);
      expect(await left()).toBe(1);
      expect(await emptyClosedCreators(app, job(60))).toBe(0);
      expect((await db.sql`SELECT id FROM messages WHERE id = ${waits}`).length).toBe(1);
      expect(await holding([open.creatorId])).toContain('messages');
    });
  });

  describe('coming back to it (Creator Terms 30.7, policy 23.3)', () => {
    const agree = (userId: string, now: Date) =>
      agreeToTerms(app, { userId, document: 'creator', version: '1.0', now });
    /** Whether a sale that started at `at` is the inviter's, or a streamer's own at all. */
    const at = async (creatorId: string, moment: Date) => {
      const [row] = await app<{ agreed: boolean; inviter: string | null }[]>`
        SELECT creator_had_agreed(${creatorId}, ${moment}) AS agreed,
               sale_referrer(${creatorId}, ${moment}) AS inviter
      `;
      return row;
    };
    const closures = (creatorId: string) => db.sql`
      SELECT closed_at, reopened_at, closed_user_id FROM creator_closures
      WHERE creator_id = ${creatorId} ORDER BY closed_at
    `;

    it('gives back the code, the page name, the money and whom they invited, and nothing else', async () => {
      const lena = await streamer('lena');
      const { creatorId, code } = lena;
      await db.sql`UPDATE creators SET invite_unlocked_at = ${NOW} WHERE id = ${creatorId}`;
      const nils = await streamer('nils', { inviterId: creatorId });
      expect(nils.referred).toBe(true);
      await giveFreeCopies(app, NOW, lena.userId);
      await insert('dashboard_settings', { creator_id: creatorId, shortcuts: false });
      await close(lena.userId);

      // Weeks later, with the same Twitch account, which has another address by now.
      const email = 'lena.now@stream.test';
      const again = { ...lena.person, email, now: day(40), scopes: ['openid'] };
      const back = await signInCreator(app, again);
      expect(back).toEqual({
        ...{ userId: expect.any(String), creatorId, code },
        ...{ newCreator: false, reopened: true, newIdentity: true, referred: false },
      });
      expect(back.userId).not.toBe(lena.userId);
      expect(await state(creatorId)).toEqual({
        ...{ status: 'active', user_id: back.userId, email, gone: false, cause: null },
      });
      expect(await closures(creatorId)).toEqual([
        { closed_at: NOW, reopened_at: day(40), closed_user_id: lena.userId },
      ]);
      const [kept] = await db.sql`
        SELECT c.handle, i.scopes, i.updated_at AS seen,
               (SELECT count(*)::int FROM channels WHERE creator_id = c.id) AS channels,
               (SELECT bool_and(wanted) FROM eventsub_subscriptions WHERE creator_id = c.id) AS watched
        FROM creators c JOIN oauth_identities i ON i.user_id = c.user_id WHERE c.id = ${creatorId}
      `;
      expect(kept).toEqual({
        ...{ handle: 'lena', scopes: ['openid'], seen: day(40), channels: 1, watched: true },
      });
      // What was deleted stays deleted, and nothing of it works before they agree again.
      expect(await holding([lena.email])).toEqual([]);
      expect(await holding([creatorId])).not.toContain('dashboard_settings');
      expect(await usableCodes(app, [String(code)])).toEqual([]);
      expect(await giveFreeCopies(app, day(40), back.userId)).toEqual({ creator: 0, playtest: 0 });
      expect((await signInCreator(app, again)).reopened).toBe(false);
      await agree(back.userId, day(41));
      expect(await usableCodes(app, [String(code)])).toHaveLength(1);
      await fullTier(creatorId);
      expect(await giveFreeCopies(app, day(41), back.userId)).toEqual({ creator: 3, playtest: 0 });

      // The inviter's share: not while they were away, nor before they had agreed again.
      for (const [when, inviter] of [
        [day(-1 / 86_400), null],
        [new Date(NOW.getTime()), null],
        [day(40.5), null],
        [day(41), creatorId],
      ] as const) {
        expect((await at(nils.creatorId, when))?.inviter, String(when)).toBe(inviter);
      }
      expect(await at(creatorId, day(1))).toMatchObject({ agreed: true });
      expect(await at(creatorId, day(40.5))).toMatchObject({ agreed: false });
      expect(await at(creatorId, day(41))).toMatchObject({ agreed: true });
    });

    it('is told to the address it had before, when it comes back on another one', async () => {
      const queue = async () => ({ send: async () => 'job' });
      const mail = {
        ...{ queue, requestId: 'req_back' },
        // Nobody adds a sign-in here: they come back with the one that they had.
        added: (): never => {
          throw new Error('no sign-in was added');
        },
      };
      /** Closed with money on its way, so we still know where they were. */
      const closed = async (seed: string) => {
        const f = await seedPaidOrder(db.sql, seed);
        const userId = await owner(f.creatorId);
        const twitchAccount = { ...twitch(seed), channel: null };
        await insert('oauth_identities', {
          ...{ user_id: userId, provider: 'twitch', provider_subject: twitchAccount.subject },
          scopes: [],
        });
        await sell(f);
        await close(userId);
        return { ...f, person: { ...twitchAccount, now: day(2) }, email: await address(userId) };
      };
      const told = async (creatorId: string) => {
        const [row] = await db.sql`
          SELECT a.after, a.actor, m.recipient, m.template_id AS template, m.kind
          FROM audit_log a LEFT JOIN messages m
            ON m.creator_id = ${creatorId} AND m.template_id = 'account.came_back'
          WHERE a.entity = ${`creator:${creatorId}`} AND a.action = 'creator.come_back'
        `;
        return row;
      };

      const moved = await closed('thief');
      const back = await signInCreator(app, moved.person, mail);
      expect(back).toMatchObject({ creatorId: moved.creatorId, reopened: true });
      expect(await told(moved.creatorId)).toEqual({
        ...{ after: { address: 'other' }, actor: 'system:sign-in' },
        ...{ recipient: moved.email, template: 'account.came_back', kind: 'service' },
      });
      // Signing in once more tells nobody anything.
      await signInCreator(app, { ...moved.person, now: day(3) }, mail);
      const [count] = await db.sql`
        SELECT count(*)::int AS n FROM messages WHERE template_id = 'account.came_back'
      `;
      expect(count).toEqual({ n: 1 });

      const same = await closed('owner_back');
      await signInCreator(app, { ...same.person, email: same.email ?? '' }, mail);
      expect(await told(same.creatorId)).toMatchObject({
        ...{ after: { address: 'same' }, recipient: null },
      });

      // Without money that waits, the address is forgotten with the account.
      const quiet = await streamer('quiet_back');
      await close(quiet.userId);
      await signInCreator(app, { ...quiet.person, email: 'new@stream.test', now: day(1) }, mail);
      expect(await told(quiet.creatorId)).toMatchObject({
        ...{ after: { address: 'forgotten' }, recipient: null },
      });
    });

    it('is told to the address before also when it closes again before that email went out', async () => {
      const queue = async () => ({ send: async () => 'job' });
      const mail = {
        ...{ queue, requestId: 'req_haste' },
        added: () => ({ kind: 'sign_in' as const, subject: 'Somebody signed in', body: 'By it.' }),
      };
      const f = await seedPaidOrder(db.sql, 'in_haste');
      const userId = await owner(f.creatorId);
      const person = { ...twitch('in_haste'), channel: null, now: day(2) };
      await insert('oauth_identities', {
        ...{ user_id: userId, provider: 'twitch', provider_subject: person.subject, scopes: [] },
      });
      await sell(f);
      await close(userId);
      const before = await address(userId);
      const back = await signInCreator(app, person, mail);
      expect(back).toMatchObject({ creatorId: f.creatorId, reopened: true });
      // Another account signs in as well, a tip of ours waits, and one email was given up.
      const google = { ...person, provider: 'google' as const, subject: 'g-haste' };
      await signInCreator(app, google, mail);
      await insert('messages', {
        ...{ creator_id: f.creatorId, recipient: person.email, kind: 'nudge' },
        ...{ template_id: 'invite-ask', idempotency_key: 'nudge:haste' },
      });
      const mails = async () => {
        const rows = await db.sql<{ id: string; to: string; template: string }[]>`
          SELECT id, recipient AS to, template_id AS template FROM messages
          WHERE creator_id = ${f.creatorId} ORDER BY id
        `;
        return rows.map((row) => ({ ...row }));
      };
      await insert('messages', {
        ...{ creator_id: f.creatorId, recipient: person.email, kind: 'service' },
        ...{ template_id: 'account.came_back', idempotency_key: 'came_back:haste' },
        ...{ cancelled_at: day(2), cancel_reason: 'refused' },
      });
      const [cameBack, notice, tip, givenUp] = await mails();
      expect([cameBack, notice, tip, givenUp]).toMatchObject([
        { to: before, template: 'account.came_back' },
        { to: person.email, template: 'account.notice' },
        { template: 'invite-ask' },
        { to: person.email, template: 'account.came_back' },
      ]);

      // What tells them of it goes out, whatever happens to the account; what we start ourselves does not.
      await close(back.userId, 'account', day(2));
      expect(await mails()).toEqual([cameBack, notice]);
      const again = await signInCreator(app, { ...person, now: day(3) }, mail);
      expect(again).toMatchObject({ creatorId: f.creatorId, reopened: true });
      expect(await mails()).toEqual([cameBack, notice]);
      expect(
        await db.sql`
        SELECT emailed_at, undelivered FROM account_notices WHERE message_id = ${notice?.id ?? ''}
      `,
      ).toEqual([{ emailed_at: null, undelivered: false }]);

      // Once they went, they go with the account like any other.
      await db.sql`
        UPDATE messages SET sent_at = ${day(3)}, provider_id = 'sent-' || id
        WHERE creator_id = ${f.creatorId}
      `;
      await close(again.userId, 'account', day(4));
      expect(await mails()).toEqual([]);
      expect(
        await db.sql`
        SELECT emailed_at, undelivered FROM account_notices
        WHERE creator_id = ${f.creatorId} AND subject = 'Somebody signed in'
      `,
      ).toEqual([{ emailed_at: day(3), undelivered: false }]);
      // A notice whose email is gone by now keeps nothing else here.
      const last = await signInCreator(app, { ...person, now: day(5) });
      await insert('messages', {
        ...{ creator_id: f.creatorId, recipient: person.email, kind: 'nudge' },
        ...{ template_id: 'invite-ask', idempotency_key: 'nudge:haste-2' },
      });
      await close(last.userId, 'account', day(6));
      expect(await mails()).toEqual([]);
    });

    it('is told to that address when the new one only looks like it', async () => {
      const queue = async () => ({ send: async () => 'job' });
      const mail = {
        ...{ queue, requestId: 'req_tag' },
        added: (): never => {
          throw new Error('no sign-in was added');
        },
      };
      /** Closed at `from` with money on its way, and back at `to`: who heard of it, and what was logged. */
      const moves = async (seed: string, from: string, to: string) => {
        const f = await seedPaidOrder(db.sql, seed);
        const userId = await owner(f.creatorId);
        await db.sql`UPDATE users SET email = ${from}, email_normalized = ${normalizeEmail(from)}
          WHERE id = ${userId}`;
        const person = { ...twitch(seed), email: to, channel: null, now: day(2) };
        await insert('oauth_identities', {
          ...{ user_id: userId, provider: 'twitch', provider_subject: person.subject, scopes: [] },
        });
        await sell(f);
        await close(userId);
        await signInCreator(app, person, mail);
        const [row] = await db.sql<{ logged: string; heard: string | null }[]>`
          SELECT a.after->>'address' AS logged, m.recipient AS heard
          FROM audit_log a LEFT JOIN messages m
            ON m.creator_id = ${f.creatorId} AND m.template_id = 'account.came_back'
          WHERE a.entity = ${`creator:${f.creatorId}`} AND a.action = 'creator.come_back'
        `;
        return [row?.logged, row?.heard];
      };
      // At most hosts a "+" is a letter like any other, so this can be somebody else's mailbox.
      expect(await moves('with_tag', 'rosa@stream.test', 'rosa+x@stream.test')).toEqual([
        ...['other', 'rosa@stream.test'],
      ]);
      expect(await moves('at_gmail', 'rosa.b@gmail.com', 'RosaB+x@googlemail.com')).toEqual([
        ...['same', null],
      ]);
    });

    it('gives the share of a sale by somebody they invited to who earned it, and to nobody twice', async () => {
      const f = await seedPaidOrder(db.sql, 'returns');
      const late = await seedPaidOrder(db.sql, 'returns_late', { codeOf: f });
      const after = await seedPaidOrder(db.sql, 'returns_after', { codeOf: f });
      const inviter = await owner(f.referrerId);
      const google = { ...twitch('returns_r'), provider: 'google' as const, channel: null };
      await insert('oauth_identities', {
        ...{ user_id: inviter, provider: 'google', provider_subject: google.subject },
        scopes: [],
      });
      await close(inviter);
      const back = await signInCreator(app, { ...google, now: day(40) });
      expect(back).toMatchObject({ creatorId: f.referrerId, reopened: true, code: null });
      await agree(back.userId, day(41));
      await db.sql`UPDATE orders SET created_at = ${day(20)} WHERE id = ${late.orderId}`;
      await db.sql`UPDATE orders SET created_at = ${day(42)} WHERE id = ${after.orderId}`;
      // The ledger holds to the same rule, whenever the sale is posted.
      await expect(sell(late, f.referrerId)).rejects.toThrow(/only while the referral counts/);
      await expect(sell(f, null)).rejects.toThrow(/only while the referral counts/);
      await expect(sell(after, null)).rejects.toThrow(/only while the referral counts/);
      await sell(late, null);
      await sell(f);
      await sell(after, f.referrerId);
      // What is owed to them is owed to the account that they have now.
      expect((await closingChoice(app, back.userId, day(43))).waits).toBe(true);
      expect((await closingChoice(app, inviter, day(43))).waits).toBe(false);
    });

    it('is on the account that they kept for their games', async () => {
      const ada = await streamer('ada');
      const { copy } = await played(ada.userId);
      expect(await close(ada.userId, 'creator')).toBe('creator');
      const [away] = await db.sql<{ id: string }[]>`
        SELECT user_id AS id FROM creators WHERE id = ${ada.creatorId}
      `;
      const back = await signInCreator(app, { ...ada.person, now: day(2) });
      expect(back).toMatchObject({
        ...{ userId: ada.userId, creatorId: ada.creatorId, reopened: true },
      });
      expect(await state(ada.creatorId)).toMatchObject({ status: 'active', user_id: ada.userId });
      const [copies] = await db.sql`
        SELECT count(*)::int AS n FROM entitlements WHERE id = ${copy} AND status = 'active'
      `;
      expect(copies).toEqual({ n: 1 });
      // They agreed as somebody else, and do it again.
      expect(await usableCodes(app, [String(ada.code)])).toEqual([]);
      const [agreed] = await db.sql`
        SELECT count(*) FILTER (WHERE user_id = ${ada.userId})::int AS now,
               count(*) FILTER (WHERE user_id = ${away?.id ?? ''})::int AS before
        FROM terms_acceptances WHERE document = 'creator'
      `;
      expect(agreed).toEqual({ now: 0, before: 1 });
      await agree(ada.userId, day(3));
      expect(await usableCodes(app, [String(ada.code)])).toHaveLength(1);
    });

    it('leads to the account that they have by now, if they made another one', async () => {
      const two = await streamer('two');
      await close(two.userId);
      const google = { ...twitch('two'), provider: 'google' as const, channel: null };
      const second = await signInCreator(app, { ...google, now: day(1) });
      expect(second).toMatchObject({ newCreator: true, reopened: false });
      expect(second.creatorId).not.toBe(two.creatorId);
      // The Twitch account of the closed one now also proves the channel of the other.
      const back = await signInCreator(app, { ...two.person, now: day(2) });
      expect(back).toMatchObject({ userId: second.userId, creatorId: second.creatorId });
      expect(back.reopened).toBe(false);
      expect(await state(two.creatorId)).toEqual({ ...GONE, user_id: two.userId });
      const [identity] = await db.sql`
        SELECT user_id, scopes FROM oauth_identities WHERE provider_subject = ${two.person.subject}
      `;
      expect(identity).toEqual({ user_id: two.userId, scopes: [] });
    });

    it('is not for a page that gives nobody an account, nor while sign-ups are closed', async () => {
      const ed = await streamer('ed');
      await played(ed.userId);
      await close(ed.userId, 'creator');
      const before = await state(ed.creatorId);
      const closed = signInCreator(app, { ...ed.person, now: day(1), signupsOpen: false });
      await expect(closed).rejects.toThrow(SignupsClosedError);
      expect(await signInKnown(app, { ...ed.person, now: day(1) })).toEqual({ userId: ed.userId });
      expect(await state(ed.creatorId)).toEqual(before);
      // Their games are gone too, and with them the account that the address led to.
      await close(ed.userId, 'account', day(2));
      expect(await signInKnown(app, { ...ed.person, now: day(3) })).toBeNull();
      expect(await holding([ed.email])).toEqual([]);
      expect(await state(ed.creatorId)).toEqual(before);
    });

    it('does not end a suspension', async () => {
      const ty = await streamer('ty');
      await db.sql`UPDATE creators SET status = 'suspended' WHERE id = ${ty.creatorId}`;
      await close(ty.userId);
      const back = await signInCreator(app, { ...ty.person, now: day(1) });
      await agree(back.userId, day(1));
      expect(await state(ty.creatorId)).toMatchObject({ status: 'suspended', gone: false });
      expect(await usableCodes(app, [String(ty.code)])).toEqual([]);
    });

    it('can be done as often as they like', async () => {
      const kai = await streamer('kai');
      let { userId } = kai;
      const accounts = [userId];
      for (const round of [1, 2]) {
        await close(userId, 'account', day(round * 10));
        const back = await signInCreator(app, { ...kai.person, now: day(round * 10 + 5) });
        expect(back).toMatchObject({ creatorId: kai.creatorId, reopened: true });
        userId = back.userId;
        accounts.push(userId);
        await agree(userId, day(round * 10 + 6));
      }
      expect(new Set(accounts).size).toBe(3);
      expect(await closures(kai.creatorId)).toEqual([
        { closed_at: day(10), reopened_at: day(15), closed_user_id: accounts[0] },
        { closed_at: day(20), reopened_at: day(25), closed_user_id: accounts[1] },
      ]);
      // Whether they had agreed is answered for the account that they were on at the time.
      const had = async (days: number) => (await at(kai.creatorId, day(days)))?.agreed;
      expect([
        await had(1),
        await had(15.5),
        await had(16),
        await had(25.5),
        await had(26),
      ]).toEqual([true, false, true, false, true]);
      await fullTier(kai.creatorId);
      expect(await giveFreeCopies(app, day(26), userId)).toEqual({ creator: 3, playtest: 0 });
    });

    it('is over after 90 days without a word, and they can come back again', async () => {
      const [quiet, plays] = [await streamer('quiet'), await streamer('plays')];
      const { copy } = await played(plays.userId);
      await close(quiet.userId);
      await close(plays.userId, 'creator');
      const back = await signInCreator(app, { ...quiet.person, now: day(10) });
      await signInCreator(app, { ...plays.person, now: day(10) });
      const unfinished = (days: number) =>
        closeUnfinishedSignups(app, { before: day(days - 90), now: day(days), limit: 100 });
      // The others of these tests who stopped somewhere go first.
      await unfinished(99.9);
      for (const { creatorId } of [quiet, plays]) {
        expect(await state(creatorId)).toMatchObject({ status: 'active', gone: false });
      }
      expect(await unfinished(100.1)).toBe(2);
      expect(await state(quiet.creatorId)).toEqual({ ...GONE, user_id: back.userId });
      const after = await state(plays.creatorId);
      expect(after).toEqual({ ...GONE, user_id: expect.any(String) });
      expect(after?.user_id).not.toBe(plays.userId);
      // Only the streamer's account closed: the game is still theirs.
      expect(await address(plays.userId)).toBe(plays.email);
      const [game] = await db.sql`SELECT status FROM entitlements WHERE id = ${copy}`;
      expect(game).toEqual({ status: 'active' });
      for (const { person, creatorId } of [quiet, plays]) {
        const third = await signInCreator(app, { ...person, now: day(120) });
        expect(third).toMatchObject({ creatorId, reopened: true });
      }
    });

    it('happens once when they sign in twice at once, or in the moment of the closing', async () => {
      const zoe = await streamer('zoe');
      await close(zoe.userId);
      const both = await atOnce(
        db.sql,
        (tx) => tx`SELECT FROM oauth_identities WHERE user_id = ${zoe.userId} FOR UPDATE`,
        [1, 2].map(() => () => signInCreator(app, { ...zoe.person, now: day(1) })),
      );
      expect(both.map(({ reopened }) => reopened).sort()).toEqual([false, true]);
      expect(new Set(both.map(({ userId }) => userId)).size).toBe(1);
      expect(await closures(zoe.creatorId)).toHaveLength(1);

      // A sign-in that waited for the closing to end comes after it.
      const uma = await streamer('uma');
      let signing: Promise<unknown> = Promise.resolve();
      await app.begin(async (tx) => {
        await tx`SELECT FROM oauth_identities WHERE user_id = ${uma.userId} FOR UPDATE`;
        signing = signInCreator(app, { ...uma.person, now: day(1) });
        await someoneWaits(db.sql);
        await tx`UPDATE users SET deleted_at = ${NOW} WHERE id = ${uma.userId}`;
        await tx`UPDATE creators SET status = 'closed' WHERE id = ${uma.creatorId}`;
        await tx`
          INSERT INTO creator_closures (creator_id, closed_at, cause)
          VALUES (${uma.creatorId}, ${NOW}, 'asked')
        `;
        await tx`DELETE FROM channels WHERE creator_id = ${uma.creatorId}`;
      });
      expect(await signing).toMatchObject({ creatorId: uma.creatorId, reopened: true });
      expect((await state(uma.creatorId))?.user_id).not.toBe(uma.userId);
    });
  });
});
