import { terms } from '@sp/config';
import {
  type AddressMail,
  ANSWER_TEMPLATE_ID,
  BANK_DETAILS_TEMPLATE_ID,
  createSessionStore,
  EMAIL_CHANGE_TEMPLATE_ID,
  FIRST_SALE_CLEARED_TEMPLATE_ID,
  type HistoryReply,
  issueConsoleInvite,
  LAUNCH_TEMPLATE_ID,
  LEAD_STATUSES,
  type LeadNext,
  LINK_FIX_TEMPLATE_ID,
  MESSAGE_CANCEL_REASONS,
  migrate,
  NO_SALE_TEMPLATE_ID,
  NOTICE_TEMPLATE_ID,
  NOTIFY_CONFIRM_TEMPLATE_ID,
  CAME_BACK_TEMPLATE_ID,
  PAYOUT_DETAILS_TEMPLATE_ID,
  PAYOUT_PAID_TEMPLATE_ID,
  PLAYTEST_TEMPLATE_IDS,
  RECAP_TEMPLATE_ID,
  type RateLimiter,
  RECEIPT_TEMPLATE,
  REFUND_FAILED_TEMPLATE,
  REFUND_TEMPLATE,
  REPLY_SIGN_IN_TEMPLATE_ID,
  SEQUENCE_TEMPLATE_IDS,
  type SessionStore,
  SIGN_IN_CODE_TEMPLATE_ID,
  STALL_TEMPLATE_ID,
} from '@sp/db';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  emailName,
  eventName,
  eventSource,
  notSentWords,
  outcomeWords,
  replyNotes,
  wordsOf,
} from './chrome/history-copy';
import { canStop, LEAD_STATUS, leadNextWords, mailWords } from './chrome/lead-copy';
import { findLeadsRoute } from './lib/leads';

const ORIGIN = 'https://streamerpay.example';
const NOW = new Date('2027-01-08T09:00:00Z');
const allowAll: RateLimiter = { check: async () => ({ allowed: true }) };

/** "Find a lead" on the console (plan 14.2 Leads), on a real database as the app. */
describe('the route that finds a lead', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  let founderCookie = '';
  let buyerCookie = '';

  const ask = async (body: unknown, cookie = founderCookie) => {
    const response = await findLeadsRoute(() => ({
      sql: app,
      sessions,
      limiter: allowAll,
      origin: ORIGIN,
      env: { TRUSTED_PROXY_HEADER: undefined },
      clock: () => NOW,
      dates: () => Promise.resolve({ locale: 'en-GB', timeZone: 'Europe/Stockholm' }),
    }))(
      new Request(`${ORIGIN}/console/api/leads/find`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify(body),
      }),
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    return {
      status: response.status,
      body: (await response.json()) as {
        leads: { id: string; email: string }[];
        more: boolean;
        error?: { code: string };
      },
    };
  };
  const found = async (find: string) => {
    const { status, body } = await ask({ find });
    expect(status).toBe(200);
    return body.leads.map((lead) => lead.email);
  };

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    sessions = createSessionStore(app);
    const { userId } = await issueConsoleInvite(db.sql, { email: 'owner@example.test', now: NOW });
    const cookie = async (id: string, method: 'passkey' | 'email_code') =>
      `__Host-sp_session=${(await sessions.signIn({ userId: id, method })).token}`;
    founderCookie = await cookie(userId, 'passkey');
    const [buyer] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('buyer@example.test', 'buyer@example.test')
      RETURNING id
    `;
    buyerCookie = await cookie(buyer?.id ?? '', 'email_code');
    await db.sql`
      INSERT INTO leads (email, email_normalized, name, form_date, channel_url_hint,
                         import_batch_id, mx_ok, status, created_at)
      VALUES
        ('maya.plays@gmail.com', 'mayaplays@gmail.com', 'Maya', '2026-11-05',
         'https://www.twitch.tv/mayaplays', gen_random_uuid(), true, 'engaged',
         '2026-12-31T23:30:00Z'),
        ('100%_jon@example.test', '100%_jon@example.test', NULL, NULL, NULL,
         gen_random_uuid(), true, 'imported', '2026-12-30T10:00:00Z')
    `;
    await db.sql`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, created_at)
      SELECT 'crowd' || n || '@example.test', 'crowd' || n || '@example.test', gen_random_uuid(),
             true, '2026-12-01T10:00:00Z'::timestamptz + n * interval '1 minute'
      FROM generate_series(1, 21) n
    `;
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app?.end({ timeout: 5 });
  });

  it('is for founders only, with a passkey', async () => {
    for (const cookie of ['', buyerCookie]) {
      const { status, body } = await ask({ find: 'maya' }, cookie);
      expect(status).toBe(401);
      expect(body.error?.code).toBe('unauthorized');
      expect(JSON.stringify(body)).not.toContain('mayaplays');
    }
  });

  it('finds them by address, name and channel, in the reader’s own dates', async () => {
    const { body } = await ask({ find: '  MAYA ' });
    expect(body).toMatchObject({
      leads: [
        {
          email: 'maya.plays@gmail.com',
          name: 'Maya',
          formDate: '5 Nov 2026',
          status: 'engaged',
          statusLabel: 'Engaged',
          statusTone: 'success',
          wave: '—',
          // Half past eleven at night in UTC is the next day in Stockholm.
          imported: '1 Jan 2027, 00:30',
        },
      ],
      more: false,
    });
    expect(await found('m.a.y.a.plays+form@gmail.com')).toEqual(['maya.plays@gmail.com']);
    expect(await found('twitch.tv/mayaplays')).toEqual(['maya.plays@gmail.com']);
    expect(await found('nobody by this name')).toEqual([]);
    // Signs that a pattern would read as anything are themselves.
    expect(await found('%_')).toEqual(['100%_jon@example.test']);
  });

  it('says when there are more than it shows', async () => {
    const { body } = await ask({ find: 'crowd' });
    expect(body.leads).toHaveLength(20);
    expect(body.leads[0]?.email).toBe('crowd21@example.test');
    expect(body.more).toBe(true);
    expect((await ask({ find: 'crowd2' })).body).toMatchObject({ more: false });
  });

  it('refuses a request without words to look for', async () => {
    for (const body of [{}, { find: '' }, { find: '   ' }, { find: 'a\u0000b' }]) {
      const { status, body: answer } = await ask(body);
      expect(status).toBe(400);
      expect(answer.error?.code).toBe('invalid_request');
    }
    expect((await ask({ find: 'x'.repeat(201) })).status).toBe(400);
  });
});

const date = (at: Date) => at.toISOString().slice(0, 10);
const says = (next: LeadNext) => leadNextWords(next, date, NOW);

describe('a lead in words', () => {
  it('has a name for every status', () => {
    expect(Object.keys(LEAD_STATUS).toSorted()).toEqual([...LEAD_STATUSES].toSorted());
  });

  it('says what they get next', () => {
    expect(says({ state: 'no_wave' })).toBe('It’s in no wave yet, so nothing goes out.');
    const later = new Date('2027-01-12T09:00:00Z');
    expect(says({ state: 'due', step: 2, at: later, held: null })).toBe(
      'E2 goes out on 2027-01-12.',
    );
    expect(says({ state: 'due', step: 1, at: later, held: 'wave' })).toBe(
      'E1 is due on 2027-01-12. It waits: the wave is paused.',
    );
    expect(says({ state: 'due', step: 1, at: NOW, held: null })).toBe(
      'E1 is due. It goes out within minutes.',
    );
    expect(says({ state: 'due', step: 2, at: NOW, held: 'reply' })).toBe(
      'E2 is due. It waits until a founder settles what they wrote.',
    );
    expect(says({ state: 'queued', step: 1, held: null })).toBe('E1 is on its way.');
    expect(says({ state: 'queued', step: 1, held: 'switch' })).toBe(
      'E1 is due. It waits: the kill switch for lead waves is off.',
    );
    expect(says({ state: 'queued', step: 3, held: 'news' })).toBe(
      'E3 is due. It waits: the playtest it was about is over.',
    );
    expect(says({ state: 'failed', step: 2 })).toBe(
      'E2 could not be sent, and we don’t try again.',
    );
    expect(says({ state: 'waits_for_e3' })).toBe(
      'E1 and E2 went out. E3 goes with the first playtest or the launch.',
    );
    expect(says({ state: 'finished' })).toBe('E1, E2 and E3 went out. The sequence is over.');
    expect(says({ state: 'opted_out' })).toBe(
      'They turned invitations off, so nothing more of the sequence goes out.',
    );
    expect(says({ state: 'stopped', why: 'engaged' })).toBe(
      'They wrote to us or signed in, so the sequence has stopped.',
    );
    expect(says({ state: 'stopped', why: 'suppressed' })).toBe(
      'One of us blocked the address, so the sequence has stopped.',
    );
  });

  it('says what mail they get, and whether there is any to stop', () => {
    const mail = (given: Partial<AddressMail>): AddressMail => ({
      email: 'maya@example.test',
      stopped: null,
      on: ['lead_mail', 'nudges', 'recaps'],
      launch: false,
      paused: false,
      closed: false,
      ...given,
    });
    const told = (given: Partial<AddressMail>) => [mailWords(mail(given)), canStop(mail(given))];
    expect(told({})).toEqual(['Everything.', true]);
    expect(told({ on: ['lead_mail', 'recaps'], launch: true, paused: true })).toEqual([
      'Only “News and invitations” and “Recaps”. The launch email they asked for goes too. They paused tips, recaps and playtest invitations for now.',
      true,
    ]);
    expect(told({ on: [] })).toEqual([
      'They turned every kind off. Only receipts, payout notices and codes they ask for still go.',
      false,
    ]);
    // Somebody who unsubscribed and then asked to be told of the launch gets that one email.
    expect(told({ stopped: 'unsubscribe', on: [], launch: true })).toEqual([
      'They unsubscribed. Only receipts, payout notices and codes they ask for still go. The launch email they asked for goes too.',
      true,
    ]);
    expect(told({ on: [], closed: true })).toEqual([
      'Their account is closed. We only still write about money that isn’t settled yet.',
      false,
    ]);
    expect(told({ stopped: 'bounce', on: [] })).toEqual([
      'Nothing, not even receipts: an email to it bounced.',
      false,
    ]);
    expect(mailWords(mail({ stopped: 'complaint', on: [] }))).toContain(
      'they reported one as spam',
    );
    expect(mailWords(mail({ stopped: 'manual', on: [] }))).toContain('one of us blocked it');
  });
});

describe('a history in words', () => {
  it('has a name for every email and event that we know, and shows others by their own', () => {
    const known = [
      ...Object.values(SEQUENCE_TEMPLATE_IDS),
      REPLY_SIGN_IN_TEMPLATE_ID,
      NOTIFY_CONFIRM_TEMPLATE_ID,
      ANSWER_TEMPLATE_ID,
      NOTICE_TEMPLATE_ID,
      EMAIL_CHANGE_TEMPLATE_ID,
      LINK_FIX_TEMPLATE_ID,
      NO_SALE_TEMPLATE_ID,
      STALL_TEMPLATE_ID,
      RECEIPT_TEMPLATE,
      SIGN_IN_CODE_TEMPLATE_ID,
      PAYOUT_PAID_TEMPLATE_ID,
      FIRST_SALE_CLEARED_TEMPLATE_ID,
      BANK_DETAILS_TEMPLATE_ID,
      RECAP_TEMPLATE_ID,
      REFUND_TEMPLATE,
      REFUND_FAILED_TEMPLATE,
      ...Object.values(PLAYTEST_TEMPLATE_IDS),
      LAUNCH_TEMPLATE_ID,
      PAYOUT_DETAILS_TEMPLATE_ID,
      CAME_BACK_TEMPLATE_ID,
    ];
    for (const templateId of known) expect(emailName({ templateId })).not.toBe(templateId);
    expect(emailName({ templateId: 'lead.e1' })).toBe('E1');
    expect(emailName({ templateId: 'lead.e3' })).toBe('E3');
    expect(emailName({ templateId: 'constructor' })).toBe('constructor');
    expect(eventName({ event: 'lead.engaged' })).toBe('Engaged: wrote to us or signed in');
    expect(eventName({ event: 'creator.something_new' })).toBe('creator.something_new');
    expect(eventSource({ source: 'reply_classifier' })).toBe('Their email');
    expect(eventSource({ source: 'settlement' })).toBe('A payment');
    expect(eventSource({ source: 'clearing' })).toBe('End of the refund window');
    expect(eventSource({ source: 'something_new' })).toBe('something_new');
  });

  it('says why an email did not go', () => {
    for (const because of MESSAGE_CANCEL_REASONS) {
      expect(notSentWords({ because, kind: 'nudge' })).toMatch(/^[A-Z].*\.$/);
    }
    expect(notSentWords({ because: 'nudge_gap', kind: 'nudge' })).toContain(
      `${terms.nudge_min_gap_days} days`,
    );
    expect(notSentWords({ because: 'paused', kind: 'nudge' })).toBe(
      'Our emails to them were paused.',
    );
    expect(notSentWords({ because: 'paused', kind: 'sequence' })).toBe(
      'The sequence was on hold, so it was put back.',
    );
    expect(notSentWords({ because: null, kind: 'nudge' })).toBe('');
  });

  it('says what came of an email', () => {
    expect(outcomeWords({ harm: [], reactions: [] })).toBe('');
    expect(outcomeWords({ harm: ['bounce'], reactions: [] })).toBe('It bounced.');
    expect(
      outcomeWords({ harm: ['complaint'], reactions: ['signed_in', 'replied', 'unsubscribed'] }),
    ).toBe(
      `They reported it as spam. Within ${terms.fast_signal_hours} hours they signed in, then wrote to us, then unsubscribed.`,
    );
    expect(outcomeWords({ harm: [], reactions: ['paused'] })).toBe(
      `Within ${terms.fast_signal_hours} hours they paused our emails.`,
    );
  });

  it('says what to know about a reply, and when its words cannot be shown', () => {
    const reply = (given: Partial<HistoryReply>): HistoryReply => ({
      what: 'reply',
      id: '01900000-0000-7000-8000-000000000001',
      at: NOW,
      from: 'maya@example.test',
      senderCheck: 'pass',
      words: { subject: 'Re: a code', text: 'Yes', attachments: 0, whole: false, quotedFor: [] },
      category: 'interested',
      settled: true,
      item: null,
      ...given,
    });
    expect(replyNotes(reply({}))).toEqual([]);
    expect(replyNotes(reply({ settled: false, category: null }))).toEqual([
      'It is still being sorted.',
    ]);
    expect(replyNotes(reply({ settled: false, item: { id: 'x', open: true } }))).toEqual([]);
    expect(replyNotes(reply({ senderCheck: 'fail' }))[0]).toContain('someone else may have');
    expect(
      replyNotes(
        reply({
          senderCheck: 'none',
          words: { subject: '', text: 'x', attachments: 2, whole: true, quotedFor: [] },
        }),
      ),
    ).toEqual([
      'Their mail provider does not say whether they wrote it.',
      'Only quoted mail was found, so all of it is here.',
      '2 files came with it, which we do not keep.',
    ]);
    expect(wordsOf('sealed')).toBe('It cannot be opened with the keys we have.');
    expect(wordsOf({ text: '' })).toBe('The email has no text.');
    expect(wordsOf({ text: 'Hi' })).toBe('Hi');
    expect(wordsOf(null)).toBeNull();
  });
});
