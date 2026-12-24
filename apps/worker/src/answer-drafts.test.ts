import { bankAnswers, migrate } from '@sp/db';
import { ANSWER_TOPICS } from '@sp/domain';
import { ANSWER_DRAFTS, checkDraft, fillSlots, termSlotValues, type AnswerText } from '@sp/emails';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import { beforeAll, describe, expect, it } from 'vitest';

const ourHosts = ['streamerpay.example'];

/**
 * The first entries of the answer bank, as the database holds them (migration 0063, plan 11.3,
 * P22): the drafts in @sp/emails, which no founder has approved yet, so the model sees none of them.
 * Every figure in them is a slot that the terms fill.
 */
describe('the first answers of the bank (M1b.7)', () => {
  const db = useTestDatabase();
  let rows: AnswerText[] = [];
  let statuses = new Set<string>();

  beforeAll(async () => {
    await migrate(db.url);
    const stored = await bankAnswers(db.sql);
    rows = stored.map(({ topic, question, answer }) => ({ topic, question, answer }));
    statuses = new Set(stored.map(({ status }) => status));
  }, DATABASE_HOOK_TIMEOUT_MS);

  it('are seeded as drafts, word for word and in the order written in @sp/emails', () => {
    // The bank is listed by topic; within one, the order is the one they were written in.
    const written = [...ANSWER_TOPICS]
      .sort()
      .flatMap((topic) => ANSWER_DRAFTS.filter((draft) => draft.topic === topic));
    expect(rows).toEqual(written);
    expect(statuses).toEqual(new Set(['draft']));
  });

  it('cover every topic of the bank', () => {
    expect(new Set(rows.map(({ topic }) => topic))).toEqual(new Set(ANSWER_TOPICS));
  });

  it('could be approved as they are, with a value for every slot', () => {
    for (const { question, answer } of rows) {
      const problems = [question, answer].flatMap((text) => checkDraft(text, { ourHosts }));
      expect({ question, problems }).toEqual({ question, problems: [] });
      expect(fillSlots(answer, termSlotValues())).not.toMatch(/\{\{|\}\}/);
    }
  });

  it('say what the terms say, once their slots are filled', () => {
    const said = (question: string) => {
      const answer = rows.find((row) => row.question === question)?.answer ?? '';
      return fillSlots(answer, termSlotValues());
    };
    expect(said('How much do I earn?')).toContain(
      'You get 30% of each sale after sales tax and card fees.',
    );
    expect(said('What is the launch boost?')).toMatch(/^Your first 5 cleared sales, .* pay 50% of/);
    expect(said('What do I get for inviting another streamer?')).toMatch(
      /^You get 5% of each sale made with their code, after sales tax and card fees/,
    );
    expect(said('How do my code and my link work?')).toMatch(/^Your code takes 10% off/);
  });
});
