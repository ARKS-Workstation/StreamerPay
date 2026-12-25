import { createSessionStore } from '@sp/db';
import { seedStreamer } from '@sp/db/fixtures';
import { setTimeout as sleep } from 'node:timers/promises';

import { loadCheckouts, STEPS, type LoadBuyer } from './checkout';
import { ADDRESS_HEADER, startStack, type Stack } from './stack';
import { CHECKOUT_TARGETS, measured, missed, type CheckoutMeasure } from './targets';

export interface CheckoutRun {
  /** At least so many checkouts, begun evenly over so many minutes. */
  checkouts: number;
  minutes: number;
  say: (line: string) => void;
}

/** How long the services may still need for the last payments, once everybody has paid. */
const LAST_MS = 60_000;

/** Runs the load on a stack of its own. Resolves to what went wrong or was too slow. */
export async function runCheckoutLoad({ checkouts, minutes, say }: CheckoutRun): Promise<string[]> {
  // Each buyer opens a page a second, so a checkout takes them as many seconds as it has pages.
  const each = STEPS.length;
  const atOnce = Math.max(1, Math.round((checkouts * each) / (minutes * 60)));
  const many = Math.ceil(checkouts / atOnce) * atOnce;
  const lasts = Math.ceil((many * each) / atOnce / 60);
  say(`${many} checkouts in about ${lasts} minutes, ${atOnce} at a time`);
  const stack = await startStack();
  try {
    return await run(stack, { atOnce, many, say });
  } finally {
    await stack.stop();
  }
}

async function run(
  stack: Stack,
  { atOnce, many, say }: { atOnce: number; many: number; say: (line: string) => void },
): Promise<string[]> {
  const { sql, standIn, webhook, origin } = stack;
  await sql`UPDATE games SET status = 'on_sale'`;
  const codes: string[] = [];
  for (let nth = 1; nth <= 20; nth += 1) {
    codes.push((await seedStreamer(sql, `streamer_${nth}`)).code);
  }
  const buyers = await makeBuyers(stack, many);
  const times = new Map<CheckoutMeasure, number[]>();
  const took = (what: CheckoutMeasure, milliseconds: number) => {
    const all = times.get(what) ?? [];
    times.set(what, all);
    all.push(milliseconds);
  };

  let last = performance.now();
  let paid = 0;
  const result = await loadCheckouts({
    ...{ origin, buyers, codes, atOnce, took, addressHeader: ADDRESS_HEADER },
    games: ['horror', 'cozy', 'szr'],
    pay: async (page) => {
      const charge = standIn.pay(page);
      const since = performance.now();
      const [event] = standIn.eventsOf('checkout.session.completed').slice(-1);
      if (!event) throw new Error('Stripe made no event of it');
      const status = await standIn.send(event, webhook);
      took('the webhook', performance.now() - since);
      if (status !== 200) throw new Error(`our webhook answered ${status}`);
      await arrives(stack, String(charge.metadata.order_id), since, took);
      paid += 1;
      if (performance.now() - last < 30_000) return;
      last = performance.now();
      say(`${paid} of ${many} are through`);
    },
  });

  const problems = [...new Set(result.errors)].map((error) => {
    const often = result.errors.filter((one) => one === error).length;
    return often > 1 ? `${error} (${often} times)` : error;
  });
  problems.push(...stack.errors.map((line) => `in the log: ${line}`));
  problems.push(...(await booksOf(stack, many)));
  say('');
  say(`${result.requests} requests and ${paid} payments in ${Math.round(result.seconds)} s`);
  const row = (name: string, cells: string[]) =>
    say(`${name.padEnd(28)}${cells.map((cell) => cell.padStart(20)).join('')}`);
  row('', ['half', '95 of 100', '99 of 100', 'the slowest']);
  for (const [name, target] of Object.entries(CHECKOUT_TARGETS)) {
    const got = measured(times.get(name as CheckoutMeasure) ?? []);
    const misses = missed(name, got, target);
    problems.push(...misses);
    row(name, [
      ...[`${got.p50} ms`, `${got.p95} ms (${target.p95})`, `${got.p99} ms (${target.p99})`],
      ...[`${got.max} ms`, ...(misses.length > 0 ? ['TOO SLOW'] : [])],
    ]);
  }
  return problems;
}

/** Signed-in buyers, each with an address of their own: the limits for one of them are not the load. */
async function makeBuyers({ sql }: Stack, many: number): Promise<LoadBuyer[]> {
  const store = createSessionStore(sql);
  const users = await sql<{ id: string }[]>`
    INSERT INTO users (email, email_normalized)
    SELECT 'buyer.' || nth || '@buyer.test', 'buyer.' || nth || '@buyer.test'
    FROM generate_series(1, ${many}::int) nth RETURNING id
  `;
  const buyers: LoadBuyer[] = [];
  for (const [nth, { id }] of users.entries()) {
    const { token } = await store.signIn({ userId: id, method: 'email_code' });
    buyers.push({
      session: token,
      address: `10.${(nth >> 16) & 255}.${(nth >> 8) & 255}.${nth & 255}`,
    });
  }
  return buyers;
}

/** Waits until a payment has done what it should, for its buyer and in the ledger. */
async function arrives(
  { sql }: Stack,
  orderId: string,
  since: number,
  took: (what: CheckoutMeasure, milliseconds: number) => void,
): Promise<void> {
  let theirs = false;
  while (performance.now() - since < LAST_MS) {
    const [order] = await sql<{ licence: boolean; posted: boolean }[]>`
      SELECT EXISTS (SELECT FROM entitlements WHERE order_id = ${orderId} AND status = 'active')
          AS licence,
        EXISTS (SELECT FROM ledger_entry_groups WHERE order_id = ${orderId} AND kind = 'sale')
          AS posted
    `;
    if (order?.licence && !theirs) {
      theirs = true;
      took('until the game is theirs', performance.now() - since);
    }
    if (order?.posted) {
      took('until the ledger has it', performance.now() - since);
      return;
    }
    await sleep(100);
  }
  throw new Error(`an order was not ${theirs ? 'in the ledger' : 'paid'} after a minute`);
}

/** Every payment has its order, its licence and its posting, and no job has failed. */
async function booksOf({ sql, standIn }: Stack, many: number): Promise<string[]> {
  const [books] = await sql<{ paid: number; open: number; posted: number; failed: number }[]>`
    SELECT (SELECT count(*)::int FROM orders WHERE status = 'paid') AS paid,
      (SELECT count(*)::int FROM orders WHERE status <> 'paid') AS open,
      (SELECT count(*)::int FROM ledger_entry_groups WHERE kind = 'sale') AS posted,
      (SELECT count(*)::int FROM pgboss.job WHERE state IN ('failed', 'retry')) AS failed
  `;
  const { paid = 0, open = 0, posted = 0, failed = 0 } = books ?? {};
  const charges = [...standIn.charges.values()].filter(({ status }) => status === 'succeeded');
  return [
    ...(charges.length === many ? [] : [`${charges.length} of ${many} buyers have paid`]),
    ...(paid === charges.length ? [] : [`${paid} orders are paid, and ${charges.length} payments`]),
    ...(posted === charges.length
      ? []
      : [`${posted} of ${charges.length} sales are in the ledger`]),
    ...(open > 0 ? [`${open} orders were left open`] : []),
    ...(failed > 0 ? [`${failed} jobs failed`] : []),
  ];
}
