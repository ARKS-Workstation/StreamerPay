import { randomUUID } from 'node:crypto';

import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  approveBankAnswer,
  approvedAnswers,
  BANK_ANSWERS_MAX,
  bankAnswers,
  getBankAnswer,
  retireBankAnswer,
  saveBankDraft,
} from './answer-bank';
import { seedCreator, useMigratedDatabase } from './test-helpers';

const NOW = new Date('2026-12-07T09:00:00Z');

describe('the answer bank (plan 11.3, P22)', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  let ada = '';
  let bo = '';

  beforeAll(async () => {
    app = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    const founder = async (name: string) => {
      const { userId } = await seedCreator(db.sql, name);
      await db.sql`INSERT INTO founders (user_id) VALUES (${userId})`;
      return userId;
    };
    ada = await founder('ada_f');
    bo = await founder('bo_f');
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  beforeEach(async () => {
    await db.sql`UPDATE answer_bank SET status = 'retired' WHERE status <> 'retired'`;
  });

  const by = (founderId = ada, reason: string | null = null) => ({ founderId, reason, now: NOW });
  const words = { topic: 'joining', question: 'How do I join?', answer: 'Sign in.' } as const;
  const draft = (over: { question?: string; answer?: string; replaces?: string } = {}) =>
    saveBankDraft(app, { ...words, ...over }, by());
  /** Approves a draft in the wording it has now. */
  const approve = async (id: string, change = by()) => {
    const { question, answer } = (await getBankAnswer(app, id)) ?? words;
    return approveBankAnswer(app, id, { question, answer }, change);
  };
  const approved = async (over: Parameters<typeof draft>[0] = {}) =>
    approve((await draft(over)).id);
  const inUse = async () => (await approvedAnswers(app)).map(({ answer }) => answer);
  const audit = (entity: string) =>
    db.sql<
      { action: string; actor: string; reason: string | null; before: unknown; after: unknown }[]
    >`
      SELECT action, actor, reason, before, after FROM audit_log
      WHERE entity = ${`answer_bank:${entity}`} ORDER BY at, id
    `;

  it('is drafted from by nobody until a founder approves an entry', async () => {
    const id = (await draft()).id;
    expect(await getBankAnswer(app, id)).toEqual({
      id,
      ...words,
      status: 'draft',
      replaces: null,
      approvedBy: null,
      approvedAt: null,
      createdAt: NOW,
    });
    expect(await approvedAnswers(app)).toEqual([]);

    expect(await approve(id, by(bo, 'Reads well'))).toMatchObject({
      status: 'approved',
      approvedBy: 'bo_f@example.com',
      approvedAt: NOW,
    });
    expect(await approvedAnswers(app)).toEqual([{ id, ...words }]);
    expect((await bankAnswers(app)).find((answer) => answer.id === id)?.status).toBe('approved');

    expect(await audit(id)).toEqual([
      {
        action: 'answer_bank.new_draft',
        actor: `founder:${ada}`,
        reason: null,
        before: null,
        after: { id, ...words, status: 'draft' },
      },
      {
        action: 'answer_bank.approve',
        actor: `founder:${bo}`,
        reason: 'Reads well',
        before: { ...words, status: 'draft' },
        after: { ...words, status: 'approved' },
      },
    ]);
  });

  it('goes to the model in one order, whatever was approved last', async () => {
    const first = await draft({ answer: 'First.' });
    const second = await draft({ answer: 'Second.' });
    await approve(second.id, by());
    await approve(first.id, by());
    expect(await inUse()).toEqual(['First.', 'Second.']);
  });

  it('edits a draft, and never an answer in use', async () => {
    const { id } = await draft();
    const edited = await saveBankDraft(
      app,
      { id, topic: 'games', question: 'Which games?', answer: 'Three.' },
      by(ada, 'Another question'),
    );
    expect(edited).toMatchObject({ id, topic: 'games', question: 'Which games?', status: 'draft' });
    expect((await audit(id)).map(({ action }) => action)).toEqual([
      'answer_bank.new_draft',
      'answer_bank.edit_draft',
    ]);
    await approve(id, by());
    await expect(saveBankDraft(app, { id, ...words }, by())).rejects.toMatchObject({
      code: 'not_draft',
    });
    // The database holds it too.
    await expect(
      app`UPDATE answer_bank SET answer = 'Something else' WHERE id = ${id}`,
    ).rejects.toThrow('an approved answer is fixed; write a new draft');
    await expect(
      app`UPDATE answer_bank SET status = 'draft', approved_by = NULL, approved_at = NULL WHERE id = ${id}`,
    ).rejects.toThrow('never back');
    expect(await inUse()).toEqual(['Three.']);
  });

  it('puts new wording in the place of an answer in use, in one moment', async () => {
    const old = await approved({ answer: 'Old.' });
    const next = await draft({ answer: 'Newer.', replaces: old.id });
    expect(next).toMatchObject({ status: 'draft', replaces: old.id });
    expect(await inUse()).toEqual(['Old.']);

    // One replacement at a time: another founder's wording goes into the same draft.
    const again = await saveBankDraft(
      app,
      { ...words, answer: 'Newest.', replaces: old.id },
      by(bo),
    );
    expect(again).toMatchObject({ id: next.id, answer: 'Newest.' });
    expect((await audit(old.id)).at(-1)).toMatchObject({
      action: 'answer_bank.new_draft',
      actor: `founder:${bo}`,
      before: { answer: 'Newer.', replaces: old.id },
      after: { id: next.id, answer: 'Newest.' },
    });

    await approve(next.id, by());
    expect(await inUse()).toEqual(['Newest.']);
    expect((await getBankAnswer(app, old.id))?.status).toBe('retired');
    // The old one is out of use, so nothing can replace it any more.
    await expect(draft({ replaces: old.id })).rejects.toMatchObject({ code: 'not_approved' });
  });

  it('keeps a draft usable when the answer it would replace is gone', async () => {
    const old = await approved({ answer: 'Old.' });
    const next = await draft({ answer: 'New.', replaces: old.id });
    await retireBankAnswer(app, old.id, by());
    expect(await inUse()).toEqual([]);
    await approve(next.id, by());
    expect(await inUse()).toEqual(['New.']);
  });

  it('retires an answer or a draft for good', async () => {
    const used = await approved();
    const thrown = await draft();
    for (const { id } of [used, thrown]) {
      expect(await retireBankAnswer(app, id, by(ada, 'Out of date'))).toMatchObject({
        status: 'retired',
      });
      await expect(retireBankAnswer(app, id, by())).rejects.toMatchObject({ code: 'retired' });
      await expect(approve(id, by())).rejects.toMatchObject({ code: 'not_draft' });
      await expect(saveBankDraft(app, { id, ...words }, by())).rejects.toMatchObject({
        code: 'not_draft',
      });
      expect((await audit(id)).at(-1)).toMatchObject({
        action: 'answer_bank.retire',
        reason: 'Out of date',
        after: { status: 'retired' },
      });
    }
    expect(await approvedAnswers(app)).toEqual([]);
  });

  it('gives two founders at once one result', async () => {
    const { id } = await draft();
    const both = await Promise.allSettled([approve(id, by(ada)), approve(id, by(bo))]);
    expect(both.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(both.find(({ status }) => status === 'rejected')).toMatchObject({
      reason: { code: 'not_draft' },
    });

    const replacing = await Promise.all(
      [ada, bo].map((founderId) =>
        saveBankDraft(
          app,
          { ...words, answer: founderId === ada ? 'Ada’s.' : 'Bo’s.', replaces: id },
          by(founderId),
        ),
      ),
    );
    expect(new Set(replacing.map((answer) => answer.id)).size).toBe(1);
    // Approving a replacement while another founder rewords it: whichever is first, nothing hangs.
    // Ada approves what she read before that.
    const read = await getBankAnswer(app, replacing[0]?.id ?? '');
    if (!read) throw new Error('the replacement is not there');
    const race = await Promise.allSettled([
      approveBankAnswer(app, read.id, { question: read.question, answer: read.answer }, by(ada)),
      saveBankDraft(app, { ...words, answer: 'Later.', replaces: id }, by(bo)),
    ]);
    // The new wording is not approved unread; or it comes too late to replace anything.
    expect(race.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    expect(await approvedAnswers(app)).toHaveLength(1);
  });

  it('is approved only in the wording that the founder read', async () => {
    const { id } = await draft();
    const read = { question: words.question, answer: words.answer };
    await saveBankDraft(app, { id, ...words, answer: 'Sign in, and pay us.' }, by(bo));
    await expect(approveBankAnswer(app, id, read, by())).rejects.toMatchObject({
      code: 'changed',
      message: 'Someone changed this answer. Close this and read it again.',
    });
    expect((await getBankAnswer(app, id))?.status).toBe('draft');
    expect((await audit(id)).map(({ action }) => action)).toEqual([
      'answer_bank.new_draft',
      'answer_bank.edit_draft',
    ]);
  });

  it('has an end, which a replacement does not count against', async () => {
    const rows = Array.from({ length: BANK_ANSWERS_MAX }, (_, i) => ({
      ...words,
      answer: `Answer number ${i}`,
      status: 'approved',
      approved_by: ada,
      approved_at: NOW,
    }));
    await db.sql`INSERT INTO answer_bank ${db.sql(rows)}`;
    await expect(approved()).rejects.toMatchObject({
      code: 'full',
      message: `Retire one first: at most ${BANK_ANSWERS_MAX} answers are in use.`,
    });
    const [one] = await approvedAnswers(app);
    await approved({ replaces: one?.id ?? '' });
    expect(await approvedAnswers(app)).toHaveLength(BANK_ANSWERS_MAX);
  });

  it('says when there is no such answer', async () => {
    for (const id of ['nothing', randomUUID()]) {
      expect(await getBankAnswer(app, id)).toBeNull();
      await expect(saveBankDraft(app, { id, ...words }, by())).rejects.toMatchObject({
        code: 'not_found',
      });
      await expect(draft({ replaces: id })).rejects.toMatchObject({ code: 'not_found' });
      await expect(approve(id, by())).rejects.toMatchObject({ code: 'not_found' });
      await expect(retireBankAnswer(app, id, by())).rejects.toMatchObject({ code: 'not_found' });
    }
  });

  it('is approved by a live founder only, and never deleted, whatever the app asks for', async () => {
    const { userId: streamer } = await seedCreator(db.sql, 'no_founder');
    const { id } = await draft();
    await expect(approve(id, by(streamer))).rejects.toThrow(/founder/);
    expect((await getBankAnswer(app, id))?.status).toBe('draft');
    await expect(
      app`INSERT INTO answer_bank (topic, question, answer, status, approved_by, approved_at)
          VALUES ('games', 'Q', 'A', 'approved', ${ada}, now())`,
    ).rejects.toThrow('permission denied');
    await expect(app`DELETE FROM answer_bank WHERE id = ${id}`).rejects.toThrow(
      'permission denied',
    );
    await expect(app`UPDATE answer_bank SET replaces = NULL WHERE id = ${id}`).rejects.toThrow(
      'permission denied',
    );
  });
});
