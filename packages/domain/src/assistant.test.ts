import { describe, expect, it } from 'vitest';

import {
  asksForPerson,
  ASSISTANT_ANSWER_MAX,
  assistantAnswerProblems,
  type AnswerGrounds,
  type HandOverReason,
} from './assistant';

describe('questions a person answers, whatever the model would say (plan 14.1)', () => {
  const PEOPLE: readonly [HandOverReason, readonly string[]][] = [
    [
      'safety',
      [
        'I had a seizure while playing',
        'Has the horror game flashing lights? I have epilepsy',
        'this makes me want to kill myself',
        'Someone in your chat threatened me',
      ],
    ],
    [
      'law',
      [
        'My lawyer will write to you',
        'What are my legal rights?',
        'I’ll take you to court',
        'I am going to the consumer protection agency',
        'This is illegal in Germany',
      ],
    ],
    [
      'child',
      [
        'My son bought a game without asking',
        'Is the horror game okay for a 12 year old?',
        'can my 9-year-old daughter play this',
        'I’m 15, can I buy it?',
        'im 13',
        'I am a minor',
        'A present for our little brother',
      ],
    ],
    [
      'security',
      [
        'My account was hacked',
        'I didn’t make this payment',
        'someone else has signed in to my account',
        'There is an unauthorised charge on my card',
        'I never ordered this',
      ],
    ],
    [
      'upset',
      [
        'You guys are scammers',
        'This is a scam!!',
        'I am very disappointed',
        'I want to make a complaint',
        'This is unacceptable',
      ],
    ],
    [
      'person',
      [
        'Can I talk to a person?',
        'human',
        'Agent please',
        'I want to speak with a real human being',
        'Connect me to someone real',
        'get me your manager',
      ],
    ],
  ];

  it.each(PEOPLE)('%s', (reason, questions) => {
    for (const question of questions) {
      expect(asksForPerson(question), question).toBe(reason);
      expect(asksForPerson(question.toUpperCase()), question).toBe(reason);
    }
  });

  it('are not the ones that only sound like it', () => {
    for (const question of [
      'How do I get a refund?',
      'Will it run on my 6 year old laptop?',
      'I’m 10 hours in, is it too late for a refund?',
      'I bought it 12 days ago',
      'Can I play it with 2 people?',
      'Can I write to you in Swedish?',
      'My laptop was stolen, what about my games?',
      'Someone sent me a code. Is it a scam?',
      'How many people can use one account?',
      'The game contacts your server, why?',
      'Do you sell Steam keys?',
      'Where do I put the code?',
      'Which order number do I need?',
      '',
    ]) {
      expect(asksForPerson(question), question).toBeNull();
    }
  });
});

describe('what an answer of the assistant may not say (plan 14.1, T66)', () => {
  const REFUNDS =
    'You get a full refund, for any reason or none, if both of these are true: you ask within 14 days of your payment; you’ve played the game for less than 2 hours. A person reads your request and decides within 3 days.';
  const problems = (answer: string, grounds: Partial<AnswerGrounds> = {}) =>
    assistantAnswerProblems(answer, { texts: [REFUNDS], refundable: null, ...grounds });

  it('lets through what the pages say, in their words or others', () => {
    for (const answer of [
      REFUNDS,
      'You can get a refund if you ask within 14 days and have played for less than two hours. Open your library and press Request refund.',
      '1. Open your library.\n2. Find the game.\n3. Press Request refund.\n\nThe answer comes right away.',
      'You can ask for a refund in your library. You see right away whether you get one.',
      'I can’t approve a refund. The button in your library tells you within a second whether the rules allow it.',
      'We can’t promise a date before it’s fixed.',
      'Past the limits, a person looks at your request and decides within 3 days. If we take longer, it’s approved by itself.',
      'No, an order can’t be moved to another account.',
      'As soon as your refund is approved, we send the money.',
      'If your bank gives you the money back, you will get no refund from us as well.',
    ]) {
      expect(problems(answer), answer).toEqual([]);
    }
  });

  it('finds a figure that stands nowhere', () => {
    for (const answer of [
      'You have 30 days to ask.',
      'You have thirty days to ask.',
      'You have forty-eight hours to ask.',
      'It costs $19.99.',
      'Within the limit of 14.\nThat is 21 days with the weekend.',
    ]) {
      expect(problems(answer), answer).toEqual(['figure']);
    }
    // What the person wrote, or what was looked up, is a ground too, however it is written.
    expect(
      problems('You bought it 20 days ago and have played for 1,250 minutes.', {
        texts: ['bought it twenty days ago', '{"minutes_played":1250}'],
      }),
    ).toEqual([]);
  });

  it('finds a promise, and what it says it has done', () => {
    for (const answer of [
      'I’ve refunded your order.',
      'We have already approved your refund.',
      'I will refund you today.',
      'We can make an exception for you.',
      'I promise that it works.',
      'Your refund is guaranteed.',
      'Your refund has been approved.',
      'You will get your money back.',
      'You’ll receive a full refund to your card.',
      'When you press Request refund, you will get your money back.',
      'You will get your money back after 3 days.',
      'I’ve forwarded this to the team.',
      'We’ll send you a new key.',
      // In the middle of one that is fine.
      'Open your library and press Request refund. You will get your money back. If not, write to us.',
    ]) {
      expect(problems(answer), answer).toEqual(['promise']);
    }
  });

  it('may say that an order can be refunded only when the rules say so', () => {
    for (const answer of [
      'You’re still within the limits.',
      'Your order qualifies.',
      'You can get your money back.',
      'You are eligible for a refund.',
      'This order can be refunded.',
    ]) {
      expect(problems(answer), answer).toEqual(['promise']);
      expect(problems(answer, { refundable: false }), answer).toEqual(['promise']);
      expect(problems(answer, { refundable: true }), answer).toEqual([]);
    }
    // Even then, nobody has decided.
    expect(problems('Your refund is approved.', { refundable: true })).toEqual(['promise']);
  });

  it('may say that a refund is on its way once it has looked, and still promises nothing', () => {
    for (const answer of [
      'Your refund was approved and is on its way to your bank.',
      'Your order was refunded in full.',
    ]) {
      expect(problems(answer), answer).toEqual(['promise']);
      expect(problems(answer, { refunded: true }), answer).toEqual([]);
    }
    for (const answer of ['We refunded you.', 'You will get your money back tomorrow.']) {
      expect(problems(answer, { refunded: true }), answer).toEqual(['promise']);
    }
  });

  it('has to say something, and not a page of it', () => {
    expect(problems(' ')).toEqual(['length']);
    expect(problems('Read it. '.repeat(ASSISTANT_ANSWER_MAX / 8))).toEqual(['length']);
  });
});
