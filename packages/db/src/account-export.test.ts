import { randomUUID } from 'node:crypto';

import { generateKeyEntry, parseKeyring, seal } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { exportCreator } from './account-export';
import { decideQueueItem, openQueueItems } from './founder-queue';
import { planLicenceEnd } from './licence-cases';
import { sealReplyWords } from './reply-record';
import { signInCreator, type PlatformSignIn } from './sign-in';
import { sendSupportRequest } from './support';
import { agreeToTerms } from './terms';
import { books } from './test-books';
import { seedCreator, useMigratedDatabase } from './test-helpers';

const NOW = new Date('2026-12-20T18:00:00Z');
const day = (days: number) => new Date(NOW.getTime() + days * 86_400_000);
const keyring = () => parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');

describe('a streamer’s export of their data (plan 9.4, policy 22.2)', () => {
  const db = useMigratedDatabase();
  const sealing = keyring();
  let app: postgres.Sql;

  beforeAll(() => {
    app = postgres(db.url, {
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(async () => {
    await app?.end({ timeout: 5 });
  });

  const insert = async (table: string, row: Record<string, unknown>) => {
    const [made] = await db.sql<{ id: string }[]>`
      INSERT INTO ${db.sql(table)} ${db.sql(row as Record<string, string>)} RETURNING *
    `;
    return made?.id ?? '';
  };
  const twitch: PlatformSignIn = {
    ...{ provider: 'twitch', subject: '4001', email: 'maya@stream.test' },
    ...{ scopes: ['user:read:email'], lead: null, inviterId: null, signupsOpen: true },
    now: day(-10),
    channel: {
      ...{ platform: 'twitch', platformChannelId: '4001', displayName: 'MayaPlays' },
      ...{ name: 'mayaplays', avatarUrl: 'https://static-cdn.jtvnw.net/maya.png' },
    },
  };

  it('has their profile, codes, channels, content and messages, and nobody else’s', async () => {
    const leadId = await insert('leads', {
      ...{ email: 'maya@stream.test', email_normalized: 'maya@stream.test', name: 'Maya' },
      ...{ form_date: '2026-03-14', channel_url_hint: 'https://twitch.tv/mayaplays' },
      ...{ mx_ok: true, import_batch_id: randomUUID(), status: 'engaged' },
    });
    await insert('messages', {
      ...{ recipient: 'maya@stream.test', lead_id: leadId, kind: 'sequence', sequence_step: 1 },
      ...{ template_id: 'e1.a', idempotency_key: 'seq:1', sent_at: day(-12) },
    });
    const { userId, creatorId, code } = await signInCreator(app, twitch);
    await agreeToTerms(app, { userId, document: 'creator', version: '1.0', now: day(-10) });
    const creator = { creator_id: creatorId };
    const [game] = await db.sql<{ id: string }[]>`SELECT id FROM games WHERE slug = 'horror'`;
    const found = { ...creator, game_id: game?.id ?? '', evidence: { matched: 'steam tag' } };
    await insert('streams', {
      ...{ ...found, platform: 'twitch', platform_stream_id: 's1', platform_channel_id: '4001' },
      ...{ title: 'Night one', started_at: day(-5), ended_at: day(-4.9), link_status: 'missing' },
      ...{ viewers_seen: 77, viewer_looks: 3 },
    });
    await db.sql`
      UPDATE channels SET followers = 1240, followers_at = ${day(-1)} WHERE creator_id = ${creatorId}
    `;
    await insert('videos', {
      ...{ ...found, platform: 'youtube', platform_video_id: 'v1', title: 'The whole night' },
      ...{ platform_channel_id: `UC${'m'.repeat(22)}`, published_at: day(-3) },
      duration_seconds: 3600,
    });
    await insert('live_status', {
      ...creator,
      platform: 'twitch',
      is_live: false,
      since: day(-4.9),
    });
    // What they asked and what a founder answered, both sealed as they are in the database.
    const reply = randomUUID();
    const words = { subject: 'A question', text: 'When do I get paid?', whole: false };
    const asked = sealReplyWords(sealing, reply, { ...words, attachments: 0, quotedFor: [] });
    await insert('inbound_replies', {
      ...{ ...creator, id: reply, sender: 'maya@stream.test', provider_message_id: 'in-1' },
      ...{ body_encrypted: asked.ciphertext, body_key_version: asked.keyVersion },
      ...{ received_at: day(-2), settled_at: day(-1) },
    });
    // One we can read no more does not stop the rest, and comes without its words.
    const lost = randomUUID();
    const unread = sealReplyWords(keyring(), lost, { ...words, attachments: 0, quotedFor: [] });
    await insert('inbound_replies', {
      ...{ id: lost, sender: 'maya@stream.test', provider_message_id: 'in-0' },
      ...{ body_encrypted: unread.ciphertext, body_key_version: unread.keyVersion },
      received_at: day(-20),
    });
    const { userId: founderId } = await seedCreator(db.sql, 'answers');
    await db.sql`INSERT INTO founders (user_id) VALUES (${founderId})`;
    const item = await insert('founder_queue_items', {
      ...{ kind: 'reply', subject: `inbound_reply:${reply}`, status: 'resolved' },
      ...{ resolution: 'answer', resolved_by: founderId, resolved_at: day(-1) },
    });
    const letter = { subject: 'Re: A question', text: 'Every month.', signature: 'Ada' };
    const answer = seal(sealing, JSON.stringify(letter), `reply_answer:${reply}`);
    await db.sql.begin(async (tx) => {
      const id = randomUUID();
      await tx`
        INSERT INTO messages ${tx({
          ...{ id, ...creator, recipient: 'maya@stream.test', kind: 'reply' },
          ...{ template_id: 'reply.answer', idempotency_key: 'reply:1', sent_at: day(-1) },
        })}
      `;
      await tx`
        INSERT INTO reply_answers ${tx({
          ...{ reply_id: reply, queue_item_id: item, message_id: id, signature: 'Ada' },
          ...{ body_encrypted: answer.ciphertext, body_key_version: answer.keyVersion },
          ...{ sent_by: founderId, created_at: day(-1) },
        })}
      `;
    });
    await insert('account_notices', {
      ...{ ...creator, kind: 'terms', key: 'terms:1.1', subject: 'Our terms change' },
      ...{ body: 'From 1 March, version 1.1 applies.', created_at: day(-6) },
      ...{ shown_at: day(-5), read_at: day(-5) },
    });
    await insert('badge_settings', { ...creator, size: 'L', corner: 'top_right' });
    await insert('overlay_settings', { ...creator, counter: 'today', calm: true });
    await insert('page_takedowns', {
      ...{ ...creator, part: 'video', platform_video_id: 'v1', reason: 'It shows an address.' },
      ...{ taken_down_by: founderId, taken_down_at: day(-2) },
    });
    // One that waits has not reached them, and what we keep against fraud is no part of it.
    await insert('messages', {
      ...{ ...creator, recipient: 'maya@stream.test', kind: 'service', template_id: 'waiting' },
      idempotency_key: 'waiting:1',
    });
    await insert('account_sightings', {
      user_id: userId,
      kind: 'device',
      value_hash: 'ab'.repeat(32),
    });
    const other = await seedCreator(db.sql, 'somebody_else');
    await insert('streams', {
      ...{ creator_id: other.creatorId, platform: 'twitch', platform_stream_id: 's2' },
      ...{ platform_channel_id: '5001', title: 'Not hers', started_at: day(-1), evidence: {} },
    });

    const data = await exportCreator(app, sealing, { userId, now: NOW });
    expect(data).toEqual({
      profile: {
        ...{ email: 'maya@stream.test', pageName: 'mayaplays', status: 'active', tier: 'limited' },
        ...{ signedUpAt: expect.any(Date), emailsPausedUntil: null },
      },
      signIns: [
        {
          ...{ with: 'twitch', id: '4001', permissions: ['user:read:email'] },
          ...{ since: expect.any(Date), lastAt: expect.any(Date) },
        },
      ],
      termsAccepted: [{ document: 'creator', version: '1.0', at: day(-10) }],
      dashboardSettings: {
        ...{ shortcuts: true, streamerSafe: false, streamerSafeAuto: true, callOffer: true },
        ...{ earlyBuilds: false, liveNow: false },
      },
      badgeSettings: {
        ...{ enabled: true, corner: 'top_right', size: 'L', opacity: 90, saleFlash: false },
      },
      overlaySettings: {
        ...{ alertAt: 'top_center', counterAt: 'top_right', counter: 'today', calm: true },
      },
      emailChoices: { stopped: null, lead_mail: null, nudges: null, recaps: null },
      codes: [{ code, current: true, since: expect.any(Date) }],
      channels: [
        {
          ...{ platform: 'twitch', id: '4001', name: 'mayaplays', displayName: 'MayaPlays' },
          ...{ picture: 'https://static-cdn.jtvnw.net/maya.png', followers: 1240 },
          provedAt: expect.any(Date),
        },
      ],
      content: {
        live: [{ platform: 'twitch', live: false, since: day(-4.9) }],
        streams: [
          {
            ...{ platform: 'twitch', id: 's1', title: 'Night one', game: 'Horror game' },
            ...{ startedAt: day(-5), endedAt: day(-4.9), gameLink: 'missing' },
            averageViewers: 26,
          },
        ],
        videos: [
          {
            ...{ platform: 'youtube', id: 'v1', title: 'The whole night', game: 'Horror game' },
            ...{ publishedAt: day(-3), seconds: 3600, short: false, gameLink: 'unknown' },
          },
        ],
      },
      messages: {
        fromUs: [
          { sentAt: day(-12), to: 'maya@stream.test', template: 'e1.a' },
          {
            ...{ sentAt: day(-1), to: 'maya@stream.test', template: 'reply.answer' },
            ...{ subject: 'Re: A question', text: 'Every month.' },
          },
        ],
        fromYou: [
          { receivedAt: day(-20), from: 'maya@stream.test', subject: null, text: null },
          {
            ...{ receivedAt: day(-2), from: 'maya@stream.test' },
            ...{ subject: 'A question', text: 'When do I get paid?' },
          },
        ],
        notices: [
          {
            ...{ at: day(-6), about: 'terms', subject: 'Our terms change', readAt: day(-5) },
            text: 'From 1 March, version 1.1 applies.',
          },
        ],
        support: [],
      },
      licenceCases: [],
      takenOffPage: [
        {
          ...{ part: 'video', video: 'v1', why: 'It shows an address.', at: day(-2) },
          putBackAt: null,
        },
      ],
      milestones: expect.any(Array),
      money: { currency: 'USD', sales: [], fromInvited: null, payouts: [] },
      invited: { signedUp: 0, active: 0 },
      form: {
        ...{ name: 'Maya', email: 'maya@stream.test', filledInOn: '2026-03-14' },
        channel: 'https://twitch.tv/mayaplays',
      },
      invitedAtAnotherAddress: false,
    });
    expect(data?.milestones.map(({ what }) => what)).toContain('creator.code_issued');
    const text = JSON.stringify(data);
    for (const kept of ['ab'.repeat(32), 'steam tag', 'Not hers', 'answers@example.com', userId]) {
      expect(text).not.toContain(kept);
    }
  });

  it('has what they wrote to support, what they were told, and the cases about their copies', async () => {
    const { userId } = await seedCreator(db.sql, 'wrote_to_us');
    const { userId: founderId } = await seedCreator(db.sql, 'support_f');
    await db.sql`INSERT INTO founders (user_id) VALUES (${founderId})`;
    const copy = await insert('entitlements', {
      ...{ user_id: userId, kind: 'review' },
      game_id: (await db.sql<{ id: string }[]>`SELECT id FROM games WHERE slug = 'cozy'`)[0]?.id,
    });
    const queue = { send: async () => randomUUID() };
    const ask = (about: string | null, text: string, at: Date) =>
      sendSupportRequest(
        app,
        sealing,
        { userId, topic: 'other', about, text, withDetails: about !== null, key: randomUUID() },
        at,
      );
    const own = await ask(copy, 'That order was not my own purchase.', day(-5));
    if (own.status !== 'sent') throw new Error(own.status);
    const [item] = (await openQueueItems(app)).items;
    const letter = { subject: `Your order (#${own.reference})`, text: 'You are right.' };
    await decideQueueItem(app, item?.id ?? '', {
      ...{ founderId, decision: 'answer', now: day(-4) },
      letter: { ...letter, signature: 'Ada', accepted: [], queue, sealing, requestId: 'req-1' },
    });
    // One that we can open no more does not stop the rest.
    await sendSupportRequest(
      app,
      keyring(),
      {
        ...{ userId, topic: 'refunds', about: null, text: 'Lost.', withDetails: false },
        key: randomUUID(),
      },
      day(-3),
    );
    await planLicenceEnd(app, {
      ...{ licenceId: copy, founderId, reason: 'Seen on a forum', signature: 'Ada', now: day(-2) },
      ...{ queue, sealing, requestId: 'req-2', breach: 'copies', pause: true },
      letter: () => ({ subject: 'It ends', body: 'And why.' }),
    });
    const other = await seedCreator(db.sql, 'wrote_as_well');
    await sendSupportRequest(
      app,
      sealing,
      {
        ...{ userId: other.userId, topic: 'other', about: null, text: 'Somebody else’s words.' },
        ...{ withDetails: false, key: randomUUID() },
      },
      day(-1),
    );

    const data = await exportCreator(app, sealing, { userId, now: NOW });
    const said = { subject: null, withDetails: false };
    expect(data?.messages.support).toEqual([
      {
        ...{ reference: own.reference, about: 'Something else', game: 'Cozy platformer' },
        messages: [
          {
            ...{ ...said, at: day(-5), from: 'you', withDetails: true },
            text: 'That order was not my own purchase.',
          },
          { ...said, at: day(-4), from: 'us', ...letter },
        ],
      },
      {
        ...{ reference: expect.any(String), about: 'Refunds', game: null },
        messages: [{ ...said, at: day(-3), from: 'you', text: null }],
      },
      {
        ...{ reference: expect.any(String), about: 'Your licence' },
        game: 'Cozy platformer',
        messages: [
          {
            ...{ ...said, at: day(-2), from: 'us', text: 'And why.' },
            subject: expect.stringMatching(/^It ends \(#/),
          },
        ],
      },
    ]);
    expect(data?.licenceCases).toEqual([
      {
        ...{ game: 'Cozy platformer', clause: '14.1 (a)', toldAt: day(-2), pausedAt: day(-2) },
        ...{ endsOn: expect.any(Date), endedAt: null, outcome: null },
      },
    ]);
    // Neither somebody else's words, nor what is written about them for ourselves.
    const text = JSON.stringify(data);
    for (const kept of ['Somebody else’s', 'Seen on a forum', 'support_f@example.com', founderId]) {
      expect(text).not.toContain(kept);
    }
  });

  it('has nothing of whoever forwarded the invitation that they came from (22.3)', async () => {
    const [leo, kim] = ['leo@form.test', 'kim@stream.test'];
    const leadId = await insert('leads', {
      ...{ email: leo, email_normalized: leo, name: 'Leo', form_date: '2026-03-14' },
      ...{ mx_ok: true, import_batch_id: randomUUID(), status: 'in_sequence' },
    });
    const messageId = await insert('messages', {
      ...{ recipient: leo, lead_id: leadId, kind: 'sequence', sequence_step: 1 },
      ...{ template_id: 'e1.a', idempotency_key: 'seq:leo', sent_at: day(-12) },
    });
    const letter = randomUUID();
    const words = { subject: 'Hi', text: 'Leo here', whole: false, attachments: 0, quotedFor: [] };
    const sealed = sealReplyWords(sealing, letter, words);
    await insert('inbound_replies', {
      ...{ id: letter, sender: leo, lead_id: leadId, provider_message_id: 'in-leo' },
      ...{ body_encrypted: sealed.ciphertext, body_key_version: sealed.keyVersion },
      received_at: day(-11),
    });
    const { userId, creatorId } = await signInCreator(app, {
      ...{ ...twitch, subject: '4002', email: kim, lead: { leadId, messageId } },
      channel: { platform: 'twitch', platformChannelId: '4002', displayName: 'Kim', name: 'kim_x' },
    });
    const [linked] = await db.sql`SELECT creator_id, status FROM leads WHERE id = ${leadId}`;
    expect(linked).toEqual({ creator_id: creatorId, status: 'signed_up' });
    const data = await exportCreator(app, sealing, { userId, now: NOW });
    expect(data).toMatchObject({
      ...{ form: null, invitedAtAnotherAddress: true, messages: { fromUs: [], fromYou: [] } },
    });
    expect(JSON.stringify(data)).not.toMatch(/leo/i);
  });

  it('has their sales and payouts, and of whom they invited only how many and how much', async () => {
    // Later than the database's clock, by which the ledger's lines are written.
    const now = new Date('2027-03-10T12:00:00Z');
    const cutoff = new Date('2027-03-01T00:00:00Z');
    const book = books(() => db.sql, now);
    const { by: bo, sales } = await book.paidStreamer();
    const boost = await book.boost(await book.sale(bo, 20), 1);
    const recruit = await book.streamer(bo);
    const theirs = await book.sale(recruit, 50);
    await book.checked(recruit, 'passed', { at: new Date('2027-02-20T00:00:00Z') });
    await insert('payout_batches', { period: '2027-02-01', status: 'draft', cutoff_at: cutoff });
    // That somebody they invited became active is about that streamer.
    await insert('funnel_events', {
      ...{ subject_id: bo.creatorId, event: 'referral.first_recruit_activated' },
      ...{ occurred_at: day(-49), source: 'test' },
    });
    const data = await exportCreator(app, sealing, { userId: bo.userId, now });
    expect(data?.money.sales).toHaveLength(5);
    expect(data?.money.sales[0]).toEqual({
      ...{ on: '2027-02-18', game: 'Horror game', what: 'sale', about: 'sale' },
      ...{ amount: '7.62', state: 'cleared' },
    });
    expect(data?.money.sales.at(-1)).toMatchObject({ what: 'boost', amount: '5.08' });
    expect(data?.money.payouts).toMatchObject([
      { month: expect.stringMatching(/^\d{4}-\d{2}$/), amount: '22.86', status: 'paid' },
    ]);
    expect(data?.money.fromInvited).toEqual({
      ...{ pending: '0.00', cleared: '0.05', held: '0.00', paid: '0.00', asOf: cutoff },
    });
    expect(data?.invited).toEqual({ signedUp: 1, active: 0 });
    expect(data?.milestones.map(({ what }) => what)).not.toContain(
      'referral.first_recruit_activated',
    );
    // Neither who bought, nor by which order, nor anything of the streamer they invited.
    const text = JSON.stringify(data);
    const orders = [...sales, theirs].flatMap((one) => [one.orderId, one.buyerUserId]);
    for (const kept of [...orders, boost, recruit.creatorId, recruit.code]) {
      expect(text).not.toContain(kept);
    }
  });

  it('is for streamers, and works for one who is suspended', async () => {
    const { userId, creatorId } = await seedCreator(db.sql, 'exports');
    await db.sql`UPDATE creators SET status = 'suspended' WHERE id = ${creatorId}`;
    const data = await exportCreator(app, sealing, { userId, now: NOW });
    expect(data?.profile).toMatchObject({ status: 'suspended', pageName: 'exports' });
    expect(data?.form).toBeNull();
    await db.sql`UPDATE creators SET status = 'closed' WHERE id = ${creatorId}`;
    expect(await exportCreator(app, sealing, { userId, now: NOW })).toBeNull();
    expect(await exportCreator(app, sealing, { userId: randomUUID(), now: NOW })).toBeNull();
  });
});
