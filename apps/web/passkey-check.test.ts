import { issueConsoleInvite, migrate, type Founder } from '@sp/db';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { consoleRoutes } from './lib/console';
import { askPasskey, type ConfirmedChange } from './lib/passkey-check';
import { SoftPasskey, type AskedPasskey } from './test-fixtures/soft-passkey';

const ORIGIN = 'https://streamerpay.test';
const START = new Date('2027-03-01T09:00:00Z');

describe('a founder confirms a change with their passkey (design 8.2, Appendix B 7)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let now = START;
  let ada: Founder;
  let björn: Founder;
  let passkey: SoftPasskey;

  const change: ConfirmedChange = {
    action: 'payout_batch.approve',
    input: { batch: 'b1', transfers: 2, cents: '6000' },
  };
  const ask = (
    of: ConfirmedChange,
    answer?: ReturnType<SoftPasskey['answer']>,
    who: Founder = ada,
  ) => askPasskey(new Request(ORIGIN), { sql: app, origin: ORIGIN }, who, of, answer, now);
  /** What the browser is asked to have signed. */
  const asked = async (of: ConfirmedChange, who?: Founder) => {
    const response = await ask(of, undefined, who);
    expect(response?.status).toBe(428);
    expect(response?.headers.get('cache-control')).toBe('no-store');
    const { error } = (await response?.json()) as { error: { options: AskedPasskey } };
    expect(error).toMatchObject({ code: 'passkey_needed' });
    return error.options;
  };
  const refusal = async (response: Response | null) => {
    const { error } = (await response?.json()) as { error: { code: string } };
    return [response?.status, error.code];
  };
  const confirmations = () => db.sql`
    SELECT actor, entity, after, at FROM audit_log WHERE action = 'console.passkey.confirm'
    ORDER BY id
  `;

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    const founder = async (email: string) => {
      const { userId } = await issueConsoleInvite(db.sql, { email, now });
      return { userId, email } as Founder;
    };
    ada = await founder('ada@example.test');
    björn = await founder('bjorn@example.test');
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app?.end({ timeout: 5 });
  });
  beforeEach(async () => {
    now = START;
    await db.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`TRUNCATE audit_log, webauthn_challenges, passkey_credentials`;
    });
    passkey = await new SoftPasskey(ada.userId, ORIGIN).register(app, now);
  });

  it('asks for one of their own passkeys, and changes nothing until it has signed', async () => {
    const second = await new SoftPasskey(ada.userId, ORIGIN).register(app, now);
    await new SoftPasskey(björn.userId, ORIGIN).register(app, now);
    const options = await asked(change);
    expect(options).toMatchObject({ rpId: 'streamerpay.test', userVerification: 'required' });
    expect(options.allowCredentials?.map(({ id }) => id).sort()).toEqual(
      [passkey.id, second.id].sort(),
    );
    expect(await confirmations()).toHaveLength(0);

    expect(await ask(change, passkey.answer(options))).toBeNull();
    expect(await confirmations()).toEqual([
      {
        ...{ actor: `founder:${ada.userId}`, entity: `founder:${ada.userId}`, at: now },
        after: { passkey: passkey.id, for: 'payout_batch.approve', ...change.input },
      },
    ]);
    const [used] = await db.sql`
      SELECT sign_count::int AS count, last_used_at AS at FROM passkey_credentials WHERE id = ${passkey.id}
    `;
    expect(used).toEqual({ count: passkey.counter, at: now });
  });

  it('is good once, and for five minutes', async () => {
    const answer = passkey.answer(await asked(change));
    expect(await ask(change, answer)).toBeNull();
    expect(await refusal(await ask(change, answer))).toEqual([400, 'challenge_unusable']);

    const late = passkey.answer(await asked(change));
    now = new Date(START.getTime() + 300_000);
    expect(await refusal(await ask(change, late))).toEqual([400, 'challenge_unusable']);
    expect(await confirmations()).toHaveLength(1);
  });

  it('is for this change alone: no other batch, amount or action', async () => {
    for (const other of [
      { ...change, input: { ...change.input, batch: 'b2' } },
      { ...change, input: { ...change.input, cents: '6001' } },
      { ...change, action: 'payout_batch.paid' },
    ]) {
      const answer = passkey.answer(await asked(change));
      expect(await refusal(await ask(other, answer))).toEqual([400, 'challenge_unusable']);
      // And the try has used it up.
      expect(await refusal(await ask(change, answer))).toEqual([400, 'challenge_unusable']);
    }
    expect(await confirmations()).toHaveLength(0);
  });

  it('is for the founder who asked, with a passkey of theirs', async () => {
    const theirs = await new SoftPasskey(björn.userId, ORIGIN).register(app, now);
    const mine = await asked(change);
    expect(await refusal(await ask(change, theirs.answer(mine), björn))).toEqual([
      400,
      'challenge_unusable',
    ]);
    expect(await refusal(await ask(change, theirs.answer(await asked(change))))).toEqual([
      403,
      'passkey_refused',
    ]);
    const unknown = new SoftPasskey(ada.userId, ORIGIN);
    expect(await refusal(await ask(change, unknown.answer(await asked(change))))).toEqual([
      403,
      'passkey_refused',
    ]);
    expect(await confirmations()).toHaveLength(0);
  });

  it('refuses a passkey that was copied, that did not check its owner, or that signed elsewhere', async () => {
    const wrong = [
      async () => {
        passkey.counter = 0;
        return passkey.answer(await asked(change));
      },
      async () => passkey.answer(await asked(change), { ownerChecked: false }),
      async () => passkey.answer(await asked(change), { origin: 'https://elsewhere.test' }),
      async () => {
        const answer = passkey.answer(await asked(change));
        const { signature } = passkey.answer(await asked(change)).response;
        return { ...answer, response: { ...answer.response, signature } };
      },
    ];
    for (const answer of wrong) {
      expect(await refusal(await ask(change, await answer()))).toEqual([403, 'passkey_refused']);
      passkey.counter = 10;
    }
    expect(await confirmations()).toHaveLength(0);

    await db.sql`UPDATE passkey_credentials SET revoked_at = ${now} WHERE id = ${passkey.id}`;
    expect(await refusal(await ask(change, passkey.answer(await asked(change))))).toEqual([
      403,
      'passkey_refused',
    ]);
  });

  it('signs nobody in, and a sign-in confirms nothing', async () => {
    const deps = {
      ...{ sql: app, origin: ORIGIN, clock: () => now },
      ...{ limiter: { check: async () => ({ allowed: true }) }, env: {} },
    } as never;
    const routes = consoleRoutes(() => deps);
    const post = (body: unknown) =>
      new Request(`${ORIGIN}/console/api/sign-in`, {
        ...{ method: 'POST', headers: { 'content-type': 'application/json' } },
        body: JSON.stringify(body),
      });
    const response = passkey.answer(await asked(change));
    expect(await refusal(await routes.signIn(post({ response })))).toEqual([
      400,
      'challenge_unusable',
    ]);
    const signIn = (await (await routes.signInOptions(post({}))).json()) as AskedPasskey;
    expect(await refusal(await ask(change, passkey.answer(signIn)))).toEqual([
      400,
      'challenge_unusable',
    ]);
  });

  it('refuses an answer that is none', async () => {
    const answer = passkey.answer(await asked(change));
    for (const clientDataJSON of ['e30', 'bm90IGpzb24']) {
      const broken = { ...answer, response: { ...answer.response, clientDataJSON } };
      expect(await refusal(await ask(change, broken))).toEqual([400, 'challenge_unusable']);
    }
  });
});
