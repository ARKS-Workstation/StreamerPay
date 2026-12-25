import { describe, expect, it } from 'vitest';

import { generateKeyEntry, parseKeyring } from './keys';
import { FOUNDER_REASONS } from './model-answers';
import {
  ANSWER_TOPICS,
  keptClassification,
  quotedRecipients,
  REPLY_CATEGORIES,
  REPLY_TOPICS,
  replyActions,
  SENDER_CHECKS,
  wantsDraft,
  withoutLinkTokens,
  type ReplyActions,
  type ReplyCategory,
  type ReplyClassification,
  type SortedReply,
} from './replies';
import { unsubscribeLinks, unsubscribeToken } from './unsubscribe';

describe('the links of ours in a reply (plan 11.3, 3.7)', () => {
  const ring = () => parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
  const keyring = ring();
  const link = (email: string, key = keyring) =>
    unsubscribeLinks('https://streamerpay.example', unsubscribeToken(key, email)).page;

  it('name whom our email went to, however a mail program carries them', () => {
    const page = link('Maya@Streams.example');
    for (const text of [
      `Unsubscribe ${page} from these emails.`,
      `> Unsubscribe <${page}> from these emails.`,
      `<a href="${page}">Unsubscribe</a>`,
      `https://eu.safelinks.example/?url=${encodeURIComponent(page)}&data=05`,
      `${page.replace('?t=', '?utm_source=mail&t=')}`,
    ]) {
      expect(quotedRecipients(keyring, text), text).toEqual(['maya@streams.example']);
      expect(withoutLinkTokens(text)).not.toMatch(/[A-Za-z0-9_-]{40}/);
    }
  });

  it('name each address once, and nobody for a link that is not ours', () => {
    const text = [link('a@x.example'), link('b@x.example'), link('a@x.example')].join(' ');
    expect(quotedRecipients(keyring, text)).toEqual(['a@x.example', 'b@x.example']);
    const altered = link('a@x.example').replace(/.$/, (last) => (last === 'A' ? 'B' : 'A'));
    for (const none of [
      '',
      link('a@x.example', ring()),
      altered.slice(0, -8),
      `https://streamerpay.example/unsubscribe?t=1.${'A'.repeat(80)}`,
      'https://youtu.be/dQw4w9WgXcQ?t=42',
    ]) {
      expect(quotedRecipients(keyring, none), none).toEqual([]);
    }
  });

  it('are read up to a point: a message full of them is no reason to open each', () => {
    const forged = `?t=1.${'A'.repeat(80)} `.repeat(20);
    expect(quotedRecipients(keyring, `${forged}${link('late@x.example')}`)).toEqual([]);
    expect(quotedRecipients(keyring, `${forged.slice(90)}${link('late@x.example')}`)).toEqual([
      'late@x.example',
    ]);
  });
});

describe('what is kept of what the model said about a reply (plan 11.3)', () => {
  const said = (changes: Partial<ReplyClassification>): ReplyClassification => ({
    category: 'sent_channel_link',
    channel_urls: [],
    question_topics: [],
    needs_human: false,
    confidence: 'high',
    summary: 'Sent a channel.',
    ...changes,
  });

  it('is only the channel links that the person wrote, as they wrote them, each once', () => {
    const text = 'Mine: http://Twitch.tv/Maya_Plays and www.youtube.com/@MayaPlays. A friend: abc';
    const kept = (urls: string[]) =>
      keptClassification(said({ channel_urls: urls }), text).channel_urls;
    expect(
      kept([
        'https://www.twitch.tv/maya_plays',
        'twitch.tv/maya_plays',
        'https://www.youtube.com/@MayaPlays',
      ]),
    ).toEqual(['https://twitch.tv/Maya_Plays', 'https://www.youtube.com/@MayaPlays']);
    for (const never of [
      'https://twitch.tv/someone_else',
      'https://twitch.tv.evil.example/maya_plays',
      'https://evil.example/?u=twitch.tv/maya_plays',
      'javascript:alert(1)//twitch.tv/maya_plays',
      'https://twitch.tv/maya',
      'abc',
      '',
    ]) {
      expect(kept([never]), never).toEqual([]);
    }
  });

  it('is five links at most, however many were written', () => {
    const urls = Array.from({ length: 30 }, (_, i) => `https://twitch.tv/channel_${i}`);
    const kept = keptClassification(said({ channel_urls: urls }), urls.join(' '));
    expect(kept.channel_urls).toEqual(urls.slice(0, 5));
  });

  it('is a summary of one short line, without an address, a link or hidden characters', () => {
    const line = (summary: string) => keptClassification(said({ summary }), '').summary;
    expect(line('  Wants to join.\n\nAsks\tfor the link.  ')).toBe(
      'Wants to join. Asks for the link.',
    );
    expect(line('Maya <maya@streams.example> says see https://evil.example/x?y=1 or')).toBe(
      'Maya <…> says see … or',
    );
    expect(line('Log in at evil.example/login, or www.evil.example')).toBe('Log in at … or …');
    expect(line('Asks for 30% of 19.99, e.g. for launch.')).toBe(
      'Asks for 30% of 19.99, e.g. for launch.',
    );
    expect(line('a\u202Eb\u200Bc\u0000d\uD83D')).toBe('abc d');
    const long = line('🎮'.repeat(300));
    expect(long.length).toBeLessThanOrEqual(200);
    expect(long).toMatch(/^(?:🎮)+…$/u);
  });

  it('is found in good time in a text made to be slow', () => {
    const started = performance.now();
    for (const unit of ['a.', 'a@', '<', '-', 'www.', 'a']) {
      keptClassification(
        said({ summary: unit.repeat(50_000), channel_urls: Array(500).fill('twitch.tv/abc') }),
        unit.repeat(10_000),
      );
    }
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('names each topic once', () => {
    expect(
      keptClassification(said({ question_topics: ['payouts', 'legal', 'payouts'] }), '')
        .question_topics,
    ).toEqual(['payouts', 'legal']);
  });
});

describe('what a sorted reply leads to (plan 11.3 step 5)', () => {
  const NOTHING: ReplyActions = {
    stop: false,
    engaged: false,
    channel: false,
    invite: false,
    close: false,
    founder: null,
  };
  const after = (category: ReplyCategory, more: Partial<SortedReply> = {}): ReplyActions =>
    replyActions({
      category,
      topics: [],
      doubt: null,
      from: 'lead',
      senderCheck: 'pass',
      quotesUs: true,
      namesSupport: false,
      waits: false,
      ...more,
    });

  it('is the row of the table for each category, when a lead wrote and Claude is sure', () => {
    const rows: Record<ReplyCategory, ReplyActions> = {
      unsubscribe: { ...NOTHING, stop: true, engaged: true },
      auto_reply: NOTHING,
      interested: { ...NOTHING, engaged: true, channel: true, invite: true },
      sent_channel_link: { ...NOTHING, engaged: true, channel: true, invite: true },
      question: { ...NOTHING, engaged: true, channel: true, founder: 'They ask a question' },
      not_a_streamer: { ...NOTHING, engaged: true, close: true },
      hostile: { ...NOTHING, engaged: true, founder: 'They are angry with us' },
      other: { ...NOTHING, engaged: true, founder: 'It fits no category' },
    };
    for (const category of REPLY_CATEGORIES) {
      expect({ category, ...after(category) }).toEqual({ category, ...rows[category] });
      // Most small domains say nothing about their mail: that is no reason to doubt it.
      expect(after(category, { senderCheck: 'none' })).toEqual(rows[category]);
    }
  });

  it('is a founder’s for a money dispute, a legal matter, the press or personal data', () => {
    const founders = { legal: 0, press: 1, privacy: 2, money_dispute: 3 };
    const why = [
      'It is about a legal matter',
      'It is from the press',
      'They ask about their personal data',
      'They dispute what we paid or charged them',
    ];
    for (const category of REPLY_CATEGORIES) {
      for (const topic of REPLY_TOPICS) {
        const actions = after(category, { topics: ['earnings', topic] });
        if (topic in founders) {
          expect({ category, topic, ...actions }).toMatchObject({
            founder: why[founders[topic as keyof typeof founders]],
            invite: false,
            close: false,
            // Someone who also wants no more mail gets none meanwhile.
            stop: category === 'unsubscribe',
          });
        } else {
          expect({ category, topic, ...actions }).toEqual({ category, topic, ...after(category) });
        }
      }
    }
    // The most pressing one is what the queue says, and a founder's matter comes before a doubt.
    expect(after('hostile', { topics: ['money_dispute', 'legal'] }).founder).toBe(why[0]);
    expect(after('other', { topics: ['press'], doubt: 'low_confidence' }).founder).toBe(why[1]);
  });

  it('waits for a founder when the answer is in doubt, except that a stop is always followed', () => {
    for (const category of REPLY_CATEGORIES) {
      for (const from of ['lead', 'creator', 'unknown'] as const) {
        for (const doubt of ['low_confidence', 'needs_human'] as const) {
          expect({ category, from, doubt, ...after(category, { from, doubt }) }).toMatchObject({
            founder: FOUNDER_REASONS[doubt],
            invite: false,
            close: false,
            stop: category === 'unsubscribe',
            // A guess may be an automatic reply after all; a person who needs a person is one.
            engaged: doubt === 'needs_human' && category !== 'auto_reply',
          });
        }
      }
    }
  });

  it('changes nothing for a lead on the word of a forged sender, except that a stop counts', () => {
    const unverified = 'Their address could not be verified';
    const rows: Record<ReplyCategory, ReplyActions> = {
      unsubscribe: { ...NOTHING, stop: true },
      auto_reply: NOTHING,
      interested: { ...NOTHING, founder: unverified },
      sent_channel_link: { ...NOTHING, founder: unverified },
      question: { ...NOTHING, founder: 'They ask a question' },
      not_a_streamer: { ...NOTHING, founder: unverified },
      hostile: { ...NOTHING, founder: 'They are angry with us' },
      other: { ...NOTHING, founder: 'It fits no category' },
    };
    for (const category of REPLY_CATEGORIES) {
      expect({ category, ...after(category, { senderCheck: 'fail' }) }).toEqual({
        category,
        ...rows[category],
      });
    }
  });

  it('is a founder’s for whatever a streamer who signed up writes, except a stop', () => {
    for (const category of REPLY_CATEGORIES) {
      const { founder, ...actions } = after(category, { from: 'creator' });
      expect({ category, ...actions }).toEqual({
        category,
        ...NOTHING,
        stop: category === 'unsubscribe',
        engaged: category !== 'auto_reply',
        founder: undefined,
      });
      expect(founder === null).toBe(category === 'unsubscribe' || category === 'auto_reply');
    }
  });

  it('never answers someone we do not know (T29), and shows a founder what may matter', () => {
    for (const quotesUs of [true, false]) {
      for (const category of REPLY_CATEGORIES) {
        const actions = after(category, { from: 'unknown', quotesUs });
        expect({ category, ...actions }).toMatchObject({
          stop: category === 'unsubscribe',
          engaged: category !== 'auto_reply',
          channel: false,
          invite: false,
          close: false,
        });
        // An answer to our email is always about us. Other mail is advertising when nothing else
        // fits it, and a request to stop then says nothing of the address our emails go to.
        const settled = quotesUs ? ['auto_reply', 'unsubscribe'] : ['auto_reply', 'other'];
        expect({ category, quotesUs, settled: actions.founder === null }).toEqual({
          category,
          quotesUs,
          settled: settled.includes(category),
        });
      }
    }
  });

  it('shows a founder whatever comes from somebody whose money is still on its way (policy 23.1)', () => {
    for (const category of REPLY_CATEGORIES) {
      for (const from of ['creator', 'unknown'] as const) {
        const reply = { from, waits: true, quotesUs: false };
        expect({ category, from, ...after(category, reply) }).toMatchObject({
          founder: 'They closed their account, and something is still on its way to them',
          stop: category === 'unsubscribe',
          ...{ invite: false, close: false },
        });
        // What needs a founder for a reason of its own says so.
        expect(after(category, { ...reply, topics: ['legal'] }).founder).toContain('legal');
      }
    }
  });

  it('files no email unread that names a conversation with support', () => {
    const stranger = { from: 'unknown', quotesUs: false } as const;
    expect(after('other', stranger).founder).toBeNull();
    expect(after('other', { ...stranger, namesSupport: true }).founder).toContain(
      'names a conversation with support',
    );
    // Whoever we know is brought to a founder for what they are.
    expect(after('other', { from: 'creator', namesSupport: true }).founder).toBe(
      'It fits no category',
    );
  });

  it('leaves no reply of a person without something done for them or a founder who reads it', () => {
    for (const category of REPLY_CATEGORIES) {
      for (const from of ['lead', 'creator', 'unknown'] as const) {
        for (const senderCheck of SENDER_CHECKS) {
          for (const quotesUs of [true, false]) {
            for (const doubt of [null, 'low_confidence', 'needs_human'] as const) {
              const reply = { category, from, senderCheck, quotesUs, doubt };
              const actions = after(category, reply);
              const handled = actions.founder ?? (actions.stop || actions.invite || actions.close);
              const advertising = category === 'other' && from === 'unknown' && !quotesUs;
              expect({ ...reply, handled: Boolean(handled) }).toEqual({
                ...reply,
                handled: doubt !== null || (category !== 'auto_reply' && !advertising),
              });
            }
          }
        }
      }
    }
  });
});

describe('which replies get a draft of an answer (plan 11.3, P22)', () => {
  const sorted = (
    category: ReplyCategory,
    topics: ReplyClassification['question_topics'] = [],
  ) => ({
    category,
    question_topics: topics,
  });

  it('are questions from people we may write to, about what the answer bank can hold', () => {
    for (const from of ['lead', 'creator'] as const) {
      for (const category of REPLY_CATEGORIES) {
        expect({
          category,
          draft: wantsDraft({ sorted: sorted(category), label: null, from }),
        }).toEqual({ category, draft: category === 'question' });
      }
      for (const topic of REPLY_TOPICS) {
        const about = sorted('question', ['earnings', topic]);
        expect({ topic, draft: wantsDraft({ sorted: about, label: null, from }) }).toEqual({
          topic,
          draft: !['money_dispute', 'legal', 'press'].includes(topic),
        });
      }
      expect(wantsDraft({ sorted: null, label: null, from })).toBe(false);
    }
    expect(
      REPLY_TOPICS.filter((topic) => !(ANSWER_TOPICS as readonly string[]).includes(topic)),
    ).toEqual(['money_dispute', 'legal', 'press']);
  });

  it('are whatever a founder says is a question, and nothing they say is something else', () => {
    for (const label of REPLY_CATEGORIES) {
      for (const about of [null, sorted('hostile', ['legal']), sorted('question', ['payouts'])]) {
        expect(wantsDraft({ sorted: about, label, from: 'lead' })).toBe(label === 'question');
      }
    }
  });

  it('are never those of somebody we do not know (T29)', () => {
    for (const label of [null, ...REPLY_CATEGORIES]) {
      expect(wantsDraft({ sorted: sorted('question'), label, from: 'unknown' })).toBe(false);
    }
  });
});
