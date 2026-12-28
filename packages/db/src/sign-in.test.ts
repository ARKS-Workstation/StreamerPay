import { normalizeEmail } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { issueCreatorCode } from './codes';
import { closeAccount } from './closing';
import {
  ChannelTakenError,
  ClosedAccountError,
  signInCreator,
  signInKnown,
  SignupsClosedError,
  type PlatformSignIn,
  type SignInMail,
} from './sign-in';
import { moveCodeAway, useMigratedDatabase } from './test-helpers';

/** A creator's platform sign-in (plan 9.1, 10.6) on a real database, as the app role. */
describe('signing a creator in from a platform', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  const NOW = new Date('2027-01-10T12:00:00Z');
  let n = 0;

  beforeAll(() => {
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

  /** A Twitch sign-in no other test uses. */
  function twitch(overrides: Partial<PlatformSignIn> = {}): PlatformSignIn {
    n += 1;
    const id = String(9000 + n);
    return {
      provider: 'twitch',
      subject: id,
      email: `Streamer${n}@Example.com`,
      scopes: ['user:read:email'],
      channel: {
        platform: 'twitch',
        platformChannelId: id,
        displayName: `Streamer${n}`,
        name: `streamer${n}`,
      },
      lead: null,
      inviterId: null,
      signupsOpen: true,
      now: NOW,
      ...overrides,
    };
  }

  async function lead(email: string): Promise<{ leadId: string; messageId: string }> {
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, status)
      VALUES (${email}, ${email}, gen_random_uuid(), true, 'in_sequence') RETURNING id
    `;
    const leadId = row?.id ?? '';
    const [message] = await db.sql<{ id: string }[]>`
      INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id, idempotency_key,
                            sent_at, variant_id)
      VALUES (${email}, ${leadId}, 'sequence', 1, 'lead.e1', ${`sequence:${leadId}:1`}, now(),
              (SELECT id FROM message_variants WHERE step = 'e1' ORDER BY created_at, id LIMIT 1))
      RETURNING id
    `;
    return { leadId, messageId: message?.id ?? '' };
  }

  it('makes the user, identity, creator, channel and code, and stores no token', async () => {
    const input = twitch();
    const signedIn = await signInCreator(app, input);
    expect(signedIn).toMatchObject({ code: `STREAMER${n}`, newCreator: true });
    const [row] = await db.sql`
      SELECT u.email, u.email_normalized, i.scopes, c.handle, ch.platform, ch.platform_channel_id,
             ch.display_name, ch.verified_via, ch.verified_at
      FROM users u
      JOIN oauth_identities i ON i.user_id = u.id
      JOIN creators c ON c.user_id = u.id
      JOIN channels ch ON ch.creator_id = c.id
      WHERE u.id = ${signedIn.userId} AND c.id = ${signedIn.creatorId}
    `;
    expect(row).toEqual({
      email: `streamer${n}@example.com`,
      email_normalized: `streamer${n}@example.com`,
      scopes: ['user:read:email'],
      handle: `streamer${n}`,
      platform: 'twitch',
      platform_channel_id: input.subject,
      display_name: `Streamer${n}`,
      verified_via: 'oauth',
      verified_at: NOW,
    });
    // Nowhere to keep a token: the identity holds who, never a credential (10.6).
    const columns = await db.sql<{ column_name: string }[]>`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'oauth_identities' ORDER BY column_name
    `;
    expect(columns.map((c) => c.column_name)).toEqual([
      'created_at',
      'id',
      'provider',
      'provider_subject',
      'scopes',
      'updated_at',
      'user_id',
    ]);
  });

  it('while sign-ups are closed, lets a creator in and keeps nothing of anyone new', async () => {
    const creator = twitch();
    const first = await signInCreator(app, creator);
    expect(await signInCreator(app, { ...creator, signupsOpen: false })).toEqual({
      ...first,
      newCreator: false,
      newIdentity: false,
    });
    const fromButton = await lead(`early${n}@example.test`);
    const stranger = twitch({ signupsOpen: false, lead: fromButton });
    await expect(signInCreator(app, stranger)).rejects.toThrow(SignupsClosedError);
    // A buyer is not a creator either, and stays as they were.
    const buyer = twitch({ signupsOpen: false });
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized)
      VALUES (${buyer.email.toLowerCase()}, ${buyer.email.toLowerCase()}) RETURNING id
    `;
    await expect(signInCreator(app, buyer)).rejects.toThrow(SignupsClosedError);
    const [left] = await db.sql`
      SELECT (SELECT count(*)::int FROM users WHERE email_normalized = ${stranger.email.toLowerCase()}) AS users,
             (SELECT count(*)::int FROM oauth_identities
              WHERE provider_subject IN (${stranger.subject}, ${buyer.subject})) AS identities,
             (SELECT count(*)::int FROM creators WHERE user_id = ${user?.id ?? ''}) AS creators,
             (SELECT status FROM leads WHERE id = ${fromButton.leadId}) AS lead,
             (SELECT count(*)::int FROM funnel_events WHERE subject_id = ${fromButton.leadId}) AS events
    `;
    expect(left).toEqual({ users: 0, identities: 0, creators: 0, lead: 'in_sequence', events: 0 });
  });

  it('signs in only who has an account, for a page that gives nobody one', async () => {
    const creator = twitch();
    const first = await signInCreator(app, creator);
    expect(await signInKnown(app, creator)).toEqual({ userId: first.userId });

    // Nothing is kept of a stranger.
    const stranger = twitch();
    expect(await signInKnown(app, stranger)).toBeNull();
    const kept = async (person: PlatformSignIn) =>
      db.sql<{ user_id: string; creators: number; scopes: string[] }[]>`
        SELECT u.id AS user_id, i.scopes,
               (SELECT count(*)::int FROM creators c WHERE c.user_id = u.id) AS creators
        FROM users u LEFT JOIN oauth_identities i
          ON i.user_id = u.id AND i.provider_subject = ${person.subject}
        WHERE u.email_normalized = ${person.email.toLowerCase()}
      `;
    expect(await kept(stranger)).toEqual([]);

    // Someone with a review copy has an account and is no creator: they are in, and stay that way.
    const reviewer = twitch({ provider: 'google', channel: null, scopes: ['openid', 'email'] });
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized)
      VALUES (${reviewer.email.toLowerCase()}, ${reviewer.email.toLowerCase()}) RETURNING id
    `;
    expect(await signInKnown(app, reviewer)).toEqual({ userId: user?.id });
    expect(await kept(reviewer)).toEqual([
      { user_id: user?.id, scopes: ['openid', 'email'], creators: 0 },
    ]);
    // The account is theirs from now on, whatever address Google gives next, and what they allow
    // us is what they said last.
    const moved = { ...reviewer, email: `moved.${reviewer.email}`, scopes: ['openid'] };
    expect(await signInKnown(app, moved)).toEqual({ userId: user?.id });
    expect(await kept(moved)).toEqual([]);
    expect(await kept(reviewer)).toMatchObject([{ user_id: user?.id, scopes: ['openid'] }]);

    // One that was deleted is nobody's, whatever is left of it.
    await db.sql`UPDATE users SET deleted_at = ${NOW} WHERE id = ${user?.id ?? ''}`;
    expect(await signInKnown(app, reviewer)).toBeNull();
  });

  it('puts a Twitch channel on the list to watch, in the same transaction (10.1)', async () => {
    const watched = async (creatorId: string) => {
      const rows = await db.sql<{ type: string; twitch_user_id: string; wanted: boolean }[]>`
        SELECT type, twitch_user_id, wanted FROM eventsub_subscriptions
        WHERE creator_id = ${creatorId} ORDER BY type
      `;
      return [...rows];
    };
    const input = twitch();
    const signedIn = await signInCreator(app, input);
    const three = ['channel.update', 'stream.offline', 'stream.online'].map((type) => ({
      type,
      twitch_user_id: input.subject,
      wanted: true,
    }));
    expect(await watched(signedIn.creatorId)).toEqual(three);
    await signInCreator(app, input);
    expect(await watched(signedIn.creatorId)).toEqual(three);

    const google = await signInCreator(app, twitch({ provider: 'google', channel: null }));
    expect(await watched(google.creatorId)).toEqual([]);
    // An ID that cannot be a Twitch one costs the watching, never the sign-up.
    const odd = twitch();
    const channel = odd.channel ? { ...odd.channel, platformChannelId: 'not-a-twitch-id' } : null;
    const signedUp = await signInCreator(app, { ...odd, channel });
    expect(signedUp.newCreator).toBe(true);
    expect(await watched(signedUp.creatorId)).toEqual([]);
  });

  it('finds the same account on the next sign-in, refreshing the channel name and scopes', async () => {
    const input = twitch();
    const first = await signInCreator(app, input);
    const later = new Date(NOW.getTime() + 86_400_000);
    const again = await signInCreator(app, {
      ...input,
      scopes: ['user:read:email', 'openid'],
      channel: input.channel ? { ...input.channel, displayName: 'Renamed' } : null,
      now: later,
    });
    expect(again).toEqual({ ...first, newCreator: false, newIdentity: false });
    const [row] = await db.sql`
      SELECT i.scopes, ch.display_name, ch.refreshed_at,
             (SELECT count(*)::int FROM creator_codes WHERE creator_id = ${first.creatorId}) AS codes
      FROM oauth_identities i JOIN channels ch ON ch.platform_channel_id = i.provider_subject
      WHERE i.provider_subject = ${input.subject}
    `;
    expect(row).toEqual({
      scopes: ['user:read:email', 'openid'],
      display_name: 'Renamed',
      refreshed_at: later,
      codes: 1,
    });
  });

  /** What a sign-in has us tell somebody, and the emails that it queued. */
  const listening = () => {
    const jobs: string[] = [];
    const mail: SignInMail = {
      queue: async () => ({
        send: async (_name, { payload }) => {
          jobs.push((payload as { messageId: string }).messageId);
          return 'job';
        },
      }),
      requestId: 'req_added',
      added: ({ provider, hadAnother, others }) => ({
        kind: 'sign_in',
        subject: `A ${provider} account signed in`,
        body: `${hadAnother ? 'It had another account.' : 'We did not know it.'} Beside ${others.join(', ')}.`,
      }),
    };
    return { jobs, mail };
  };
  const added = (creatorId: string) => db.sql`
    SELECT actor, after->>'provider' AS provider, at FROM audit_log
    WHERE entity = ${`creator:${creatorId}`} AND action = 'creator.sign_in_add' ORDER BY id
  `;
  const told = (creatorId: string) => db.sql`
    SELECT subject, body FROM account_notices WHERE creator_id = ${creatorId} ORDER BY created_at, id
  `;

  it('tells a streamer when an account that we did not know can sign in to theirs', async () => {
    const { jobs, mail } = listening();
    const input = twitch();
    const made = await signInCreator(app, input, mail);
    // The account that they sign up with is nothing to tell of.
    expect([await added(made.creatorId), jobs]).toEqual([[], []]);

    // Whoever has the mailbox can make a Google account with its address.
    const google = {
      ...{ ...input, provider: 'google' as const, subject: `g-${input.subject}` },
      ...{ channel: null, now: new Date(NOW.getTime() + 86_400_000) },
    };
    const other = await signInCreator(app, google, mail);
    expect(other).toMatchObject({ creatorId: made.creatorId, newIdentity: true });
    expect(await added(made.creatorId)).toEqual([
      { actor: 'system:sign-in', provider: 'google', at: google.now },
    ]);
    // On their dashboard as well: whoever did it may be reading their emails.
    expect(await told(made.creatorId)).toEqual([
      { subject: 'A google account signed in', body: 'We did not know it. Beside twitch.' },
    ]);
    expect(jobs).toHaveLength(1);
    const [message] = await db.sql`
      SELECT recipient, template_id AS template, kind FROM messages WHERE id = ${jobs[0] ?? ''}
    `;
    expect(message).toEqual({
      ...{ recipient: `streamer${n}@example.com`, template: 'account.notice' },
      kind: 'service',
    });
    // Known by now, so the next time is an ordinary one.
    await signInCreator(app, google, mail);
    expect([(await added(made.creatorId)).length, jobs.length]).toEqual([1, 1]);

    // For a page that makes no accounts it is the same.
    const page = { ...input, subject: `t-${input.subject}`, channel: null };
    expect(await signInKnown(app, page, mail)).toEqual({ userId: made.userId });
    expect([(await added(made.creatorId)).length, jobs.length]).toEqual([2, 2]);

    // One that has a closed account of its own gets in by the address each time. The log has every
    // time, and they hear of it once in 30 days.
    const closed = twitch();
    const former = await signInCreator(app, closed, mail);
    await closeAccount(app, { userId: former.userId, scope: 'account', now: NOW });
    const at = (days: number) => ({
      ...{ ...closed, email: input.email },
      now: new Date(NOW.getTime() + days * 86_400_000),
    });
    for (const days of [2, 3, 31.9]) {
      expect(await signInCreator(app, at(days), mail)).toMatchObject({
        ...{ creatorId: made.creatorId, newIdentity: false, reopened: false },
      });
    }
    expect([(await added(made.creatorId)).length, jobs.length]).toEqual([5, 3]);
    expect((await told(made.creatorId)).at(-1)).toEqual({
      ...{ subject: 'A twitch account signed in' },
      body: 'It had another account. Beside twitch, google, twitch.',
    });
    // Not for one that nobody has used for a month: then it is news once more.
    await signInCreator(app, at(62), mail);
    expect([(await added(made.creatorId)).length, jobs.length]).toEqual([6, 4]);
    // The page that makes no accounts knows it as well.
    expect(await signInKnown(app, at(63), mail)).toEqual({ userId: made.userId });
    expect([(await added(made.creatorId)).length, jobs.length]).toEqual([7, 4]);
  });

  describe('that another account could sign in to before it was a streamer’s', () => {
    const on = (days: number) => new Date(NOW.getTime() + days * 86_400_000);
    const google = (email: string, days: number) =>
      twitch({ provider: 'google', channel: null, email, now: on(days) });
    const buyer = async (email: string) => {
      const [user] = await db.sql<{ id: string }[]>`
        INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
      `;
      return user?.id ?? '';
    };

    it('tells them of it as they join', async () => {
      const { jobs, mail } = listening();
      const person = twitch({ email: 'plays.first@example.com', now: on(40) });
      const userId = await buyer(person.email);
      // On a page for players, where nobody is told of it: there is no streamer yet.
      const earlier = google(person.email, 0);
      expect(await signInKnown(app, earlier, mail)).toEqual({ userId });
      const made = await signInCreator(app, person, mail);
      expect(made).toMatchObject({ userId, newCreator: true });
      // From now on it opens their dashboard. Of the one that they join with there is nothing to tell.
      expect(await added(made.creatorId)).toEqual([
        { actor: 'system:sign-in', provider: 'google', at: on(40) },
      ]);
      expect(await told(made.creatorId)).toEqual([
        { subject: 'A google account signed in', body: 'We did not know it. Beside twitch.' },
      ]);
      const [message] = await db.sql`SELECT recipient FROM messages WHERE id = ${jobs[0] ?? ''}`;
      expect([message?.recipient, jobs.length]).toEqual([person.email, 1]);

      await signInCreator(app, { ...person, now: on(41) }, mail);
      await signInCreator(app, { ...earlier, now: on(41) }, mail);
      expect([(await added(made.creatorId)).length, jobs.length]).toEqual([1, 1]);
    });

    it('tells nobody of the one that they always had, whichever way they join', async () => {
      const { jobs, mail } = listening();
      const person = google('same.google@example.com', 0);
      await buyer(person.email);
      await signInKnown(app, person, mail);
      const made = await signInCreator(app, { ...person, now: on(1) }, mail);
      expect(made).toMatchObject({ newCreator: true });
      expect([await added(made.creatorId), jobs]).toEqual([[], []]);
    });

    it('names it to them also when the account was made with it', async () => {
      const { mail } = listening();
      const stranger = google('joined.before@example.com', 0);
      const { creatorId } = await signInCreator(app, stranger, mail);
      const person = twitch({ email: stranger.email, now: on(1) });
      expect(await signInCreator(app, person, mail)).toMatchObject({ creatorId });
      expect(await told(creatorId)).toEqual([
        { subject: 'A twitch account signed in', body: 'We did not know it. Beside google.' },
      ]);
    });

    it('tells them as they come back to an account that they had closed, and only of the new one', async () => {
      const { jobs, mail } = listening();
      const person = twitch({ email: 'kept.games@example.com' });
      const own = google(person.email, 1);
      const made = await signInCreator(app, person, mail);
      await signInCreator(app, own, mail);
      expect([(await added(made.creatorId)).length, jobs.length]).toEqual([1, 1]);
      // They keep their games, so the address still opens an account while the streamer's side is closed.
      await db.sql`
        INSERT INTO entitlements (user_id, game_id, kind)
        SELECT ${made.userId}, id, 'review' FROM games WHERE slug = 'horror'
      `;
      await closeAccount(app, { userId: made.userId, scope: 'creator', now: on(2) });
      const meanwhile = google(person.email, 3);
      expect(await signInKnown(app, meanwhile, mail)).toEqual({ userId: made.userId });

      const back = await signInCreator(app, { ...person, now: on(50) }, mail);
      expect(back).toMatchObject({ userId: made.userId, reopened: true });
      const identity = async ({ subject }: PlatformSignIn) => {
        const [row] = await db.sql`
          SELECT id FROM oauth_identities WHERE provider = 'google' AND provider_subject = ${subject}
        `;
        return String(row?.id);
      };
      const noted = await db.sql`
        SELECT after->>'identity' AS identity, at FROM audit_log
        WHERE entity = ${`creator:${made.creatorId}`} AND action = 'creator.sign_in_add' ORDER BY id
      `;
      expect(noted).toEqual([
        { identity: await identity(own), at: on(1) },
        { identity: await identity(meanwhile), at: on(50) },
      ]);
      expect([(await told(made.creatorId)).length, jobs.length]).toEqual([2, 2]);
    });
  });

  it('keeps one account per person: a buyer with the same address becomes the creator', async () => {
    const input = twitch();
    const [buyer] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized)
      VALUES (${input.email.toLowerCase()}, ${input.email.toLowerCase()}) RETURNING id
    `;
    const signedIn = await signInCreator(app, input);
    expect(signedIn.userId).toBe(buyer?.id);
  });

  describe('with another spelling of somebody’s address', () => {
    const buyer = async (email: string) => {
      const [user] = await db.sql<{ id: string }[]>`
        INSERT INTO users (email, email_normalized) VALUES (${email}, ${normalizeEmail(email)})
        RETURNING id
      `;
      return user?.id ?? '';
    };
    const addressOf = async (userId: string) => {
      const [user] = await db.sql<{ email: string; key: string }[]>`
        SELECT email, email_normalized AS key FROM users WHERE id = ${userId}
      `;
      return user;
    };

    it('opens their account only where both are surely one mailbox', async () => {
      const dots = await buyer('maya.streams@gmail.com');
      const gmail = twitch({ email: 'MayaStreams+twitch@googlemail.com' });
      expect((await signInCreator(app, gmail)).userId).toBe(dots);
      expect(await addressOf(dots)).toEqual({
        ...{ email: 'maya.streams@gmail.com', key: 'mayastreams@gmail.com' },
      });

      // At this host, maya+x@ may be somebody else: they sign up like anybody, with an account of their own.
      const maya = await buyer('maya@mail.example');
      const other = twitch({ email: 'maya+x@mail.example' });
      expect(await signInKnown(app, { ...other, subject: `${other.subject}0` })).toBeNull();
      const joined = await signInCreator(app, other);
      expect(joined).toMatchObject({ newCreator: true, newIdentity: true });
      expect(joined.userId).not.toBe(maya);
      expect(await addressOf(joined.userId)).toEqual({
        ...{ email: 'maya+x@mail.example', key: 'maya+x@mail.example' },
      });
      const kept = await db.sql`
        SELECT (SELECT count(*)::int FROM creators WHERE user_id = ${maya}) AS creators,
               (SELECT count(*)::int FROM oauth_identities WHERE user_id = ${maya}) AS identities
      `;
      expect(kept).toEqual([{ creators: 0, identities: 0 }]);
      // Each comes back to their own, by the platform and by the address.
      expect((await signInCreator(app, other)).userId).toBe(joined.userId);
      const google = { provider: 'google', channel: null } as const;
      const theirs = twitch({ ...google, email: 'maya+x@mail.example' });
      expect((await signInCreator(app, theirs)).userId).toBe(joined.userId);
      expect(await signInKnown(app, twitch({ ...google, email: 'maya@mail.example' }))).toEqual({
        userId: maya,
      });
    });

    it('is known by its address without the tag, whoever of the two came first', async () => {
      const first = await signInCreator(app, twitch({ email: 'kim+x@mail.example' }));
      expect(await addressOf(first.userId)).toEqual({
        ...{ email: 'kim+x@mail.example', key: 'kim@mail.example' },
      });
      const second = await signInCreator(app, twitch({ email: 'kim@mail.example' }));
      expect(second.userId).not.toBe(first.userId);
      expect(await addressOf(second.userId)).toEqual({
        ...{ email: 'kim@mail.example', key: 'kim@mail.example' },
      });
      expect(await addressOf(first.userId)).toMatchObject({ key: 'kim+x@mail.example' });
      const third = await signInCreator(app, twitch({ email: 'kim+y@mail.example' }));
      expect(new Set([first.userId, second.userId, third.userId]).size).toBe(3);
    });

    it('makes one account each when they come at once', async () => {
      const people = ['ed@mail.example', 'ed+x@mail.example', 'ed+y@mail.example'].map((email) =>
        twitch({ email }),
      );
      const made = await Promise.all(people.map((person) => signInCreator(app, person)));
      expect(new Set(made.map(({ userId }) => userId)).size).toBe(3);
      for (const [i, person] of people.entries()) {
        expect((await signInCreator(app, person)).userId).toBe(made[i]?.userId);
        expect((await addressOf(made[i]?.userId ?? ''))?.email).toBe(person.email);
      }
    });
  });

  it('moves the lead from E1’s button to signed up, engaged and credited to the email', async () => {
    const input = twitch();
    const fromButton = await lead(`button${n}@example.test`);
    const signedIn = await signInCreator(app, { ...input, lead: fromButton });
    const [row] = await db.sql`
      SELECT status, creator_id FROM leads WHERE id = ${fromButton.leadId}
    `;
    expect(row).toEqual({ status: 'signed_up', creator_id: signedIn.creatorId });
    const events = await db.sql`
      SELECT event, source, variant_id = (
        SELECT variant_id FROM messages WHERE id = ${fromButton.messageId}
      ) AS credited
      FROM funnel_events WHERE subject_id = ${fromButton.leadId}
    `;
    expect(events).toEqual([{ event: 'lead.engaged', source: 'oauth_callback', credited: true }]);
  });

  it('moves a lead with the same address to signed up without a token, credited to no email', async () => {
    const input = twitch();
    const byEmail = await lead(input.email.toLowerCase());
    const signedIn = await signInCreator(app, input);
    const [row] = await db.sql`SELECT status, creator_id FROM leads WHERE id = ${byEmail.leadId}`;
    expect(row).toEqual({ status: 'signed_up', creator_id: signedIn.creatorId });
    await signInCreator(app, input);
    const events = await db.sql`
      SELECT event, source, variant_id FROM funnel_events WHERE subject_id = ${byEmail.leadId}
    `;
    // A completed sign-in is engagement, whichever way they came (11.7).
    expect(events).toEqual([{ event: 'lead.engaged', source: 'oauth_callback', variant_id: null }]);
  });

  it('gives a taken handle the next variant, as codes do', async () => {
    const first = twitch();
    const second = twitch();
    const name = `shared${n}`;
    const a = await signInCreator(app, {
      ...first,
      channel: first.channel ? { ...first.channel, name } : null,
    });
    const b = await signInCreator(app, {
      ...second,
      channel: second.channel ? { ...second.channel, name } : null,
    });
    const handles = await db.sql<{ handle: string }[]>`
      SELECT handle FROM creators WHERE id IN (${a.creatorId}, ${b.creatorId}) ORDER BY created_at
    `;
    expect(handles.map((h) => h.handle).sort()).toEqual([name, `${name}t`].sort());
    expect([a.code, b.code].sort()).toEqual([name.toUpperCase(), `${name.toUpperCase()}T`].sort());
  });

  it('makes one account when the same sign-in arrives twice at once', async () => {
    const input = twitch();
    const results = await Promise.all([signInCreator(app, input), signInCreator(app, input)]);
    expect(new Set(results.map((r) => r.creatorId)).size).toBe(1);
    const [counts] = await db.sql<{ users: number; creators: number; channels: number }[]>`
      SELECT (SELECT count(*)::int FROM users WHERE email_normalized = ${input.email.toLowerCase()}) AS users,
             (SELECT count(*)::int FROM creators WHERE id = ${results[0]?.creatorId ?? ''}) AS creators,
             (SELECT count(*)::int FROM channels WHERE platform_channel_id = ${input.subject}) AS channels
    `;
    expect(counts).toEqual({ users: 1, creators: 1, channels: 1 });
  });

  it('makes nothing when the channel is already another creator’s', async () => {
    const owner = await signInCreator(app, twitch());
    const [channel] = await db.sql<{ platform_channel_id: string }[]>`
      SELECT platform_channel_id FROM channels WHERE creator_id = ${owner.creatorId}
    `;
    // Another Twitch identity that claims the same channel ID: refused, and rolled back whole.
    const intruder = twitch();
    await expect(
      signInCreator(app, {
        ...intruder,
        channel: intruder.channel
          ? { ...intruder.channel, platformChannelId: channel?.platform_channel_id ?? '' }
          : null,
      }),
    ).rejects.toBeInstanceOf(ChannelTakenError);
    const [made] = await db.sql`
      SELECT count(*)::int AS n FROM users WHERE email_normalized = ${intruder.email.toLowerCase()}
    `;
    expect(made?.n).toBe(0);
  });

  it('refuses the identity of an account that its owner did not close', async () => {
    const input = twitch();
    const signedIn = await signInCreator(app, input);
    await db.sql`UPDATE users SET deleted_at = ${NOW} WHERE id = ${signedIn.userId}`;
    await expect(signInCreator(app, input)).rejects.toBeInstanceOf(ClosedAccountError);
    const [made] = await db.sql`
      SELECT count(*)::int AS n FROM users WHERE email_normalized = ${input.email.toLowerCase()}
    `;
    expect(made?.n).toBe(1);
  });

  it('makes a creator with no code and a neutral handle when no channel is proved (Google)', async () => {
    const input = twitch({ provider: 'google', channel: null, scopes: ['openid', 'email'] });
    const signedIn = await signInCreator(app, input);
    expect(signedIn.code).toBeNull();
    const [creator] = await db.sql<{ handle: string }[]>`
      SELECT handle FROM creators WHERE id = ${signedIn.creatorId}
    `;
    // The first channel they prove names them, and gives them their code; a second does not.
    const name = `tuber${n}`;
    const proved = {
      platform: 'twitch' as const,
      platformChannelId: `t${input.subject}`,
      displayName: name,
      name,
    };
    const again = await signInCreator(app, {
      ...input,
      provider: 'twitch',
      subject: `t${input.subject}`,
      channel: proved,
    });
    expect(again).toMatchObject({ creatorId: signedIn.creatorId, code: name.toUpperCase() });
    const handleNow = async () => {
      const [row] = await db.sql<{ handle: string }[]>`
        SELECT handle FROM creators WHERE id = ${signedIn.creatorId}
      `;
      return row?.handle;
    };
    expect(await handleNow()).toBe(name);
    await signInCreator(app, {
      ...input,
      provider: 'twitch',
      subject: `u${input.subject}`,
      channel: { ...proved, platformChannelId: `u${input.subject}`, name: 'other_name' },
    });
    expect(await handleNow()).toBe(name);
    // Public, so it says nothing of the address.
    expect(creator?.handle).toMatch(/^y[0-9]{5}y?[0-9]*$/);
  });

  it('tells the first sign-in with an account of a platform from the next ones', async () => {
    const input = twitch();
    const google = {
      ...input,
      provider: 'google' as const,
      subject: `g${input.subject}`,
      channel: null,
    };
    const said = async (signIn: PlatformSignIn) => {
      const { newCreator, newIdentity } = await signInCreator(app, signIn);
      return { newCreator, newIdentity };
    };
    expect(await said(input)).toEqual({ newCreator: true, newIdentity: true });
    expect(await said(input)).toEqual({ newCreator: false, newIdentity: false });
    // The same address with Google: a second way into the same account.
    expect(await said(google)).toEqual({ newCreator: false, newIdentity: true });
    expect(await said(google)).toEqual({ newCreator: false, newIdentity: false });
  });

  it('gives a creator whose code a founder moved a new one, whichever platform they come from', async () => {
    const input = twitch({ provider: 'google', channel: null });
    const tuber = await signInCreator(app, input);
    expect(tuber.code).toBeNull();
    const name = `famous${n}`;
    await db.sql`
      INSERT INTO channels (creator_id, platform, platform_channel_id, display_name, verified_via,
                            verified_at)
      VALUES (${tuber.creatorId}, 'youtube', ${`UC${input.subject}`}, ${name}, 'description_code',
              ${NOW})
    `;
    const first = await issueCreatorCode(app, {
      creatorId: tuber.creatorId,
      channelName: name,
      platform: 'youtube',
      now: NOW,
    });
    expect((await signInCreator(app, input)).code).toBe(first.code);

    await moveCodeAway(db.sql, first.code);
    // Creator Terms 6.8: Y and five digits, and the name stays with the founder's choice.
    const next = (await signInCreator(app, input)).code;
    expect(next).toMatch(/^Y[0-9]{5}$/);
    expect((await signInCreator(app, input)).code).toBe(next);
  });
});
