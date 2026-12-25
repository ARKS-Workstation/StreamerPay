import { CONFIRM_LINK_SECONDS } from '@sp/config';
import {
  generateKeyEntry,
  hashIp,
  MESSAGE_KINDS,
  parseKeyring,
  sendPolicy,
  uuidv7,
  type MessageKind,
  type PreferenceCategory,
} from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { saveCreatorMailChoice } from './creator-mail';
import type { TransactionalQueue } from './messages';
import {
  addNotifySignup,
  confirmNotifySignup,
  NOTIFY_CONFIRM_TEMPLATE_ID,
  notifyCounts,
  notifyLink,
  notifyListOpen,
  notifyMail,
  type NewNotifySignup,
} from './notify';
import { recipientState, saveEmailPreferences, unsubscribeAddress } from './suppressions';
import { asApp, seedCreator, useMigratedDatabase } from './test-helpers';

/** The notify-me lists (plan 9.5, T36, T57) on a real database, as the app role. */

const START = new Date('2027-03-01T18:00:00.000Z');
const later = (seconds: number) => new Date(START.getTime() + seconds * 1000);
/** The mail "News and invitations" is about. */
const ALL_NEWS = (Object.keys(MESSAGE_KINDS) as MessageKind[]).filter(
  (kind) => MESSAGE_KINDS[kind].category === 'lead_mail',
);

describe('notify-me lists (plan 9.5)', () => {
  const db = useMigratedDatabase();
  const keyring = parseKeyring(generateKeyEntry(3), { min: 32, max: 64 }, 'IP_HASH_KEYS');
  const streamers: Record<'maya' | 'alex', { creatorId: string; codeId: string }> = {
    maya: { creatorId: '', codeId: '' },
    alex: { creatorId: '', codeId: '' },
  };
  let app: postgres.Sql;

  /** Jobs queued with a sign-up, as pg-boss would hold them. */
  const jobs: { name: string; payload: object }[] = [];
  const queue: TransactionalQueue = {
    send: async (name, { payload }) => {
      jobs.push({ name, payload });
      return 'job';
    },
  };

  beforeAll(async () => {
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    for (const handle of ['maya', 'alex'] as const) {
      const { creatorId } = await seedCreator(db.sql, handle);
      const [code] = await db.sql<{ id: string }[]>`
        INSERT INTO creator_codes (code, creator_id, is_primary)
        VALUES (${handle.toUpperCase()}, ${creatorId}, true) RETURNING id
      `;
      streamers[handle] = { creatorId, codeId: code?.id ?? '' };
    }
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  let made = 0;
  /** A hash like a confirmation token's, and different each time. */
  const newHash = () => (made += 1).toString(16).padStart(64, 'a');

  /** Signs an address up and returns the hash its confirmation link is found by. */
  async function signUp(email: string, input: Partial<NewNotifySignup> = {}): Promise<string> {
    const confirmTokenHash = newHash();
    const outcome = await addNotifySignup(app, queue, {
      id: uuidv7(),
      gameSlug: 'horror',
      email,
      codeId: null,
      confirmTokenHash,
      uncounted: null,
      consentVersion: 1,
      ip: null,
      requestId: 'request-1',
      now: START,
      ...input,
    });
    expect(outcome).toBe('added');
    return confirmTokenHash;
  }

  const complain = (normalized: string) => app`
    INSERT INTO suppressions (email_normalized, reason, source)
    VALUES (${normalized}, 'complaint', 'resend:evt')
    ON CONFLICT (email_normalized) DO UPDATE
    SET reason = excluded.reason, source = excluded.source
  `;

  const counted = async (handle: 'maya' | 'alex') =>
    Object.fromEntries(
      (await notifyCounts(app, streamers[handle].creatorId)).map(({ slug, signups }) => [
        slug,
        signups,
      ]),
    );

  /** The credit and state of an address's confirmed sign-up for the horror game. */
  const confirmed = async (normalized: string) => {
    const [row] = await db.sql<{ codeId: string | null; unsubscribedAt: Date | null }[]>`
      SELECT s.creator_code_id AS "codeId", s.unsubscribed_at AS "unsubscribedAt"
      FROM notify_signups s JOIN games g ON g.id = s.game_id
      WHERE g.slug = 'horror' AND s.email_normalized = ${normalized} AND s.confirmed_at IS NOT NULL
    `;
    return row ?? null;
  };

  it('stores a sign-up unconfirmed and queues one email to the address as it was typed', async () => {
    const id = uuidv7();
    const ip = hashIp(keyring, '198.51.100.23');
    await signUp('  Viewer.One+launch@Gmail.com ', {
      id,
      codeId: streamers.maya.codeId,
      consentVersion: 2,
      ip,
    });
    const [row] = await db.sql`SELECT * FROM notify_signups WHERE id = ${id}`;
    const [game] = await db.sql`SELECT id FROM games WHERE slug = 'horror'`;
    expect(row).toMatchObject({
      game_id: game?.id,
      email: 'viewer.one+launch@gmail.com',
      email_normalized: 'viewerone@gmail.com',
      creator_code_id: streamers.maya.codeId,
      uncounted: null,
      consent_version: 2,
      confirmed_at: null,
      unsubscribed_at: null,
      ip_hmac: ip.hash,
      ip_key_version: 3,
      created_at: START,
    });
    const [message] = await db.sql`SELECT * FROM messages WHERE notify_signup_id = ${id}`;
    expect(message).toMatchObject({
      recipient: 'viewer.one+launch@gmail.com',
      kind: 'service',
      template_id: NOTIFY_CONFIRM_TEMPLATE_ID,
      idempotency_key: `notify_confirm:${id}`,
      // Mail to a viewer is never filed under the streamer it credits (AT-39).
      creator_id: null,
      lead_id: null,
    });
    expect(jobs.at(-1)).toEqual({ name: 'message-send', payload: { messageId: message?.id } });
  });

  it('adds nothing when the email cannot be queued', async () => {
    const failing: TransactionalQueue = { send: () => Promise.reject(new Error('no queue')) };
    const id = uuidv7();
    await expect(
      addNotifySignup(app, failing, {
        id,
        gameSlug: 'horror',
        email: 'unlucky@example.test',
        codeId: null,
        confirmTokenHash: newHash(),
        uncounted: null,
        consentVersion: 1,
        ip: null,
        requestId: 'request-1',
        now: START,
      }),
    ).rejects.toThrow('no queue');
    expect(await db.sql`SELECT 1 FROM notify_signups WHERE id = ${id}`).toHaveLength(0);
    expect(await db.sql`SELECT 1 FROM messages WHERE notify_signup_id = ${id}`).toHaveLength(0);
  });

  it('credits the streamer whose code was carried, once the address confirms', async () => {
    const before = await counted('maya');
    const token = await signUp('credit@example.test', { codeId: streamers.maya.codeId });
    expect(await counted('maya')).toEqual(before);
    expect(await notifyLink(app, token, later(60))).toEqual({
      state: 'waiting',
      email: 'credit@example.test',
      game: { slug: 'horror', title: 'Horror game', onSale: false },
      code: 'MAYA',
    });

    expect(await confirmNotifySignup(app, token, later(60))).toMatchObject({ state: 'listed' });
    expect(await confirmed('credit@example.test')).toMatchObject({
      codeId: streamers.maya.codeId,
    });
    expect(await counted('maya')).toEqual({ ...before, horror: (before.horror ?? 0) + 1 });
    expect(await counted('alex')).toEqual({ horror: 0, cozy: 0, szr: 0 });
    // Pressed again, or opened again later: nothing changes.
    expect(await confirmNotifySignup(app, token, later(120))).toMatchObject({ state: 'listed' });
    expect(await notifyLink(app, token, later(CONFIRM_LINK_SECONDS * 2))).toMatchObject({
      state: 'listed',
    });
    const [row] = await db.sql`
      SELECT confirmed_at FROM notify_signups WHERE email = 'credit@example.test'
    `;
    expect(row?.confirmed_at).toEqual(later(60));
  });

  it('keeps the credit with the first confirmed sign-up of a person, however they write it', async () => {
    const before = { maya: await counted('maya'), alex: await counted('alex') };
    // Maya's link came first; Alex's was confirmed first.
    const viaMaya = await signUp('two.links@gmail.com', { codeId: streamers.maya.codeId });
    const viaAlex = await signUp('Two.Links+alex@googlemail.com', {
      codeId: streamers.alex.codeId,
    });
    await confirmNotifySignup(app, viaAlex, later(10));
    expect(await confirmNotifySignup(app, viaMaya, later(20))).toMatchObject({ state: 'listed' });
    expect(await confirmed('twolinks@gmail.com')).toMatchObject({ codeId: streamers.alex.codeId });
    expect(await counted('maya')).toEqual(before.maya);
    expect(await counted('alex')).toEqual({
      ...before.alex,
      horror: (before.alex.horror ?? 0) + 1,
    });
    // Another game is another list.
    const other = await signUp('twolinks@gmail.com', {
      gameSlug: 'cozy',
      codeId: streamers.maya.codeId,
    });
    await confirmNotifySignup(app, other, later(30));
    expect(await counted('maya')).toEqual({ ...before.maya, cozy: (before.maya.cozy ?? 0) + 1 });
  });

  it('takes two links pressed at once one after the other', async () => {
    const tokens = await Promise.all(
      Array.from({ length: 4 }, (_, index) =>
        signUp('at.once@example.test', {
          codeId: index % 2 === 0 ? streamers.maya.codeId : streamers.alex.codeId,
        }),
      ),
    );
    const links = await Promise.all(
      [...tokens, ...tokens].map((token) => confirmNotifySignup(app, token, later(5))),
    );
    expect(links.map((link) => link?.state)).toEqual(Array(8).fill('listed'));
    const rows = await db.sql`
      SELECT 1 FROM notify_signups WHERE email = 'at.once@example.test' AND confirmed_at IS NOT NULL
    `;
    expect(rows).toHaveLength(1);
  });

  it('counts no throwaway address and no burst, and still puts them on the list (T57)', async () => {
    const before = await counted('maya');
    for (const uncounted of ['disposable', 'ip_burst'] as const) {
      const email = `${uncounted}@example.test`;
      const token = await signUp(email, { codeId: streamers.maya.codeId, uncounted });
      expect(await confirmNotifySignup(app, token, later(5))).toMatchObject({ state: 'listed' });
      expect(await confirmed(email)).toMatchObject({ codeId: streamers.maya.codeId });
    }
    expect(await counted('maya')).toEqual(before);
  });

  it("tells the streamer's overlay of each one that counts, once, and of nobody's address", async () => {
    const events = () => db.sql`
      SELECT e.kind, g.slug, e.is_test, e.created_at
      FROM sale_events e JOIN games g ON g.id = e.game_id
      WHERE e.creator_id = ${streamers.alex.creatorId} ORDER BY e.number
    `;
    const before = await events();
    const { codeId } = streamers.alex;
    const token = await signUp('overlay@example.test', { gameSlug: 'szr', codeId });
    expect(await events()).toEqual(before);
    await confirmNotifySignup(app, token, later(60));
    await confirmNotifySignup(app, token, later(61));
    // Somebody whose sign-up does not count, and somebody who came by themselves.
    for (const change of [{ codeId, uncounted: 'ip_burst' as const }, {}]) {
      const other = await signUp(`overlay.${made}@example.test`, change);
      await confirmNotifySignup(app, other, later(62));
    }
    const now = await events();
    expect(now.slice(before.length)).toEqual([
      { kind: 'notify_signup', slug: 'szr', is_test: false, created_at: later(60) },
    ]);
  });

  it('lets a link work for 24 hours from when its email went', async () => {
    const token = await signUp('slow@example.test');
    const day = CONFIRM_LINK_SECONDS;
    expect(await notifyLink(app, token, later(day - 1))).toMatchObject({ state: 'waiting' });
    expect(await notifyLink(app, token, later(day))).toMatchObject({ state: 'expired' });
    expect(await confirmNotifySignup(app, token, later(day))).toMatchObject({ state: 'expired' });
    expect(await confirmed('slow@example.test')).toBeNull();
    // An email that waited an hour for its turn gives the whole day still.
    await db.sql`UPDATE messages SET sent_at = ${later(3600)} WHERE recipient = 'slow@example.test'`;
    expect(await confirmNotifySignup(app, token, later(day))).toMatchObject({ state: 'listed' });
  });

  it('closes a list when its game launches', async () => {
    const waiting = await signUp('late@example.test', {
      gameSlug: 'szr',
      codeId: streamers.alex.codeId,
    });
    const early = await signUp('early@example.test', { gameSlug: 'szr' });
    await confirmNotifySignup(app, early, later(5));
    await db.sql`UPDATE games SET status = 'on_sale' WHERE slug = 'szr'`;
    try {
      const input = {
        id: uuidv7(),
        gameSlug: 'szr',
        email: 'later@example.test',
        codeId: null,
        confirmTokenHash: newHash(),
        uncounted: null,
        consentVersion: 1,
        ip: null,
        requestId: 'request-1',
        now: START,
      };
      expect(await addNotifySignup(app, queue, input)).toBe('closed');
      expect(await addNotifySignup(app, queue, { ...input, gameSlug: 'nothing' })).toBeNull();
      // Its page asks this before it opens its policy for the bot check.
      expect(await notifyListOpen(app, 'szr')).toBe(false);
      expect(await notifyListOpen(app, 'cozy')).toBe(true);
      expect(await notifyListOpen(app, 'nothing')).toBe(false);
      expect(await confirmNotifySignup(app, waiting, later(10))).toMatchObject({
        state: 'closed',
        game: { slug: 'szr', onSale: true },
        code: 'ALEX',
      });
      expect(await notifyLink(app, early, later(10))).toMatchObject({ state: 'listed' });
      expect(await counted('alex')).not.toHaveProperty('szr');
    } finally {
      await db.sql`UPDATE games SET status = 'announced' WHERE slug = 'szr'`;
    }
  });

  it('names no code that has stopped working', async () => {
    const token = await signUp('suspended@example.test', { codeId: streamers.alex.codeId });
    const status = (value: string) =>
      db.sql`UPDATE creators SET status = ${value} WHERE id = ${streamers.alex.creatorId}`;
    try {
      for (const [value, code] of [
        ['suspended', null],
        ['closed', null],
        ['paused', 'ALEX'],
      ] as const) {
        await status(value);
        expect(await notifyLink(app, token, later(1)), value).toMatchObject({ code });
      }
    } finally {
      await status('active');
    }
  });

  it('knows nothing of a token that is not one of ours', async () => {
    expect(await notifyLink(app, newHash(), START)).toBeNull();
    expect(await confirmNotifySignup(app, newHash(), START)).toBeNull();
  });

  it('tells the email whether the address is on the list already', async () => {
    const mail = async (email: string) => {
      const [row] = await db.sql<{ id: string }[]>`
        SELECT id FROM notify_signups WHERE email = ${email} ORDER BY created_at DESC, id DESC
      `;
      return app.begin((tx) => notifyMail(tx, row?.id ?? ''));
    };
    const token = await signUp('again@gmail.com');
    expect(await mail('again@gmail.com')).toEqual({
      gameTitle: 'Horror game',
      confirmTokenHash: token,
      listed: false,
    });
    await confirmNotifySignup(app, token, later(5));
    await signUp('a.gain+2@gmail.com');
    expect(await mail('a.gain+2@gmail.com')).toMatchObject({ listed: true });
    // The same address is not on another game's list.
    await signUp('again@gmail.com', { gameSlug: 'cozy', now: later(10) });
    expect(await mail('again@gmail.com')).toMatchObject({ listed: false });
    expect(await app.begin((tx) => notifyMail(tx, uuidv7()))).toBeNull();
  });

  it('takes an address off its lists when it unsubscribes, and back on when it confirms again', async () => {
    const before = await counted('maya');
    const first = await signUp('on.off@gmail.com', { codeId: streamers.maya.codeId });
    await confirmNotifySignup(app, first, later(5));
    await unsubscribeAddress(app, 'onoff@gmail.com', { source: 'one_click', now: later(60) });
    expect(await confirmed('onoff@gmail.com')).toMatchObject({ unsubscribedAt: later(60) });
    // They did sign up: the streamer's count does not go back.
    expect(await counted('maya')).toEqual({ ...before, horror: (before.horror ?? 0) + 1 });

    // Signing up again, now through Alex, puts them back; the credit stays where it was.
    const again = await signUp('onoff@gmail.com', { codeId: streamers.alex.codeId });
    expect(await notifyLink(app, again, later(90))).toMatchObject({ state: 'waiting' });
    expect(await confirmNotifySignup(app, again, later(90))).toMatchObject({ state: 'listed' });
    expect(await confirmed('onoff@gmail.com')).toEqual({
      codeId: streamers.maya.codeId,
      unsubscribedAt: null,
    });

    // The preferences page's "News and invitations" says the same thing.
    const choices = { lead_mail: false, nudges: true, recaps: true };
    await saveEmailPreferences(app, 'onoff@gmail.com', choices, later(120));
    expect(await confirmed('onoff@gmail.com')).toMatchObject({ unsubscribedAt: later(120) });
    await saveEmailPreferences(app, 'onoff@gmail.com', { ...choices, lead_mail: true }, later(130));
    expect(await confirmed('onoff@gmail.com')).toMatchObject({ unsubscribedAt: null });
  });

  it('sends the launch email by what somebody last chose, wherever they chose it', async () => {
    // A creator who is a viewer too, so the switches are on two pages and the address is one.
    const { creatorId } = await seedCreator(db.sql, 'viewer_too');
    const email = 'viewer_too@example.com';
    let at = 0;
    const now = () => later((at += 1));
    const unsubscribe = () => unsubscribeAddress(app, email, { source: 'one_click', now: now() });
    const confirm = async (gameSlug: string) =>
      confirmNotifySignup(app, await signUp(email, { gameSlug }), now());
    const onPage = (changed: Parameters<typeof saveEmailPreferences>[2]) =>
      saveEmailPreferences(app, email, changed, now());
    const inDashboard = (category: PreferenceCategory, on: boolean) =>
      saveCreatorMailChoice(app, creatorId, category, on, now());

    /** What they do, one after the other, and which mail with this switch goes to them then. */
    const steps: [string, () => Promise<unknown>, MessageKind[]][] = [
      ['unsubscribes', unsubscribe, []],
      ['confirms a sign-up after that', () => confirm('horror'), ['launch']],
      ['turns Recaps on, on the preferences page', () => onPage({ recaps: true }), ['launch']],
      ['turns Tips off in the dashboard', () => inDashboard('nudges', false), ['launch']],
      ['unsubscribes once more', unsubscribe, []],
      ['confirms another sign-up', () => confirm('cozy'), ['launch']],
      ['turns the news on, on the page', () => onPage({ lead_mail: true }), ALL_NEWS],
      ['and off', () => onPage({ lead_mail: false }), []],
      ['turns it on in the dashboard', () => inDashboard('lead_mail', true), ALL_NEWS],
      ['and off', () => inDashboard('lead_mail', false), []],
      ['confirms again', () => confirm('horror'), ['launch']],
      ['reports us as spam', () => complain(email), []],
      ['turns the news on after that', () => onPage({ lead_mail: true }), []],
    ];
    for (const [step, act, goes] of steps) {
      await act();
      const state = await recipientState(app, email, now());
      expect([step, ALL_NEWS.filter((kind) => sendPolicy(kind, state).send)]).toEqual([step, goes]);
    }
  });

  it('gives the application no way to confirm, rewrite or delete a sign-up beyond these', async () => {
    await signUp('fixed@example.test');
    const refused = (run: (tx: postgres.TransactionSql) => Promise<unknown>) =>
      expect(asApp(db.sql, run)).rejects.toThrow(/permission denied/);
    await refused((tx) => tx`UPDATE notify_signups SET uncounted = NULL`);
    await refused((tx) => tx`UPDATE notify_signups SET creator_code_id = NULL`);
    await refused((tx) => tx`UPDATE notify_signups SET email = 'other@example.test'`);
    await refused((tx) => tx`DELETE FROM notify_signups`);
    await refused(
      (tx) => tx`
        INSERT INTO notify_signups (game_id, email, email_normalized, confirm_token_hash,
                                    consent_version, confirmed_at)
        SELECT id, 'born@example.test', 'born@example.test', ${newHash()}, 1, now()
        FROM games WHERE slug = 'horror'
      `,
    );
  });

  it('sends mail about a sign-up only to its own address, and never files it under a streamer', async () => {
    const id = uuidv7();
    await signUp('own@example.test', { id });
    const message = (recipient: string, creatorId: string | null, kind = 'service') => db.sql`
      INSERT INTO messages (recipient, creator_id, notify_signup_id, kind, template_id, idempotency_key)
      VALUES (${recipient}, ${creatorId}, ${id}, ${kind}, 'x', ${`x:${uuidv7()}`})
    `;
    await expect(message('someone@example.test', null)).rejects.toThrow(
      /messages_notify_recipient/,
    );
    await expect(message('own@example.test', streamers.maya.creatorId)).rejects.toThrow(
      /messages_notify_signup/,
    );
    await message('own@example.test', null, 'launch');
    // A service message still needs somebody it belongs to.
    await expect(
      db.sql`
        INSERT INTO messages (recipient, kind, template_id, idempotency_key)
        VALUES ('own@example.test', 'service', 'x', 'x:nobody')
      `,
    ).rejects.toThrow(/messages_check2/);
  });

  it('forgets the emails with the sign-up they hold the address of', async () => {
    const id = uuidv7();
    await signUp('forget@example.test', { id });
    await db.sql`UPDATE messages SET sent_at = now() WHERE notify_signup_id = ${id}`;
    await db.sql`DELETE FROM notify_signups WHERE id = ${id}`;
    expect(await db.sql`SELECT 1 FROM messages WHERE recipient = 'forget@example.test'`).toEqual(
      [],
    );
  });
});
