import { randomUUID } from 'node:crypto';

import {
  addOfflinePlay,
  approveActivation,
  consumeActivation,
  giveDownload,
  giveFirstLicence,
  pollActivation,
  readTokenLicence,
  startActivation,
} from '@sp/db';

import {
  askRoute,
  confirmRoute,
  tellRoute,
  type RefundDeps,
  type RefundView,
} from '../../../apps/web/lib/refunds';
import { signIn, type Buyer } from './people';
import { MINUTE } from './timeline';
import { ADDRESS_HEADER, ORIGIN, type World } from './world';

/** What a buyer does with a game that is theirs (plan 6.5, 6.6, 8). */

export interface Bought {
  orderId: string;
  game: string;
  buyer: Buyer;
}

/** Where the builds are. Nobody downloads one here; that somebody asked for it is written down. */
const BUILDS = { presignGet: async (key: string) => `https://builds.example/${key}` };

/** A computer that a game is activated on, and the licence that it has there. */
export interface Computer {
  installId: string;
  entitlementId: string;
  tokenId: string;
}

/** Downloads the game, and activates it on a computer. */
export async function install(
  world: World,
  { orderId, game, buyer: { userId } }: Bought,
): Promise<Computer> {
  const { worker: sql, time } = world;
  const began = time.now;
  const [licence] = await sql<{ id: string }[]>`
    SELECT id FROM entitlements WHERE order_id = ${orderId}
  `;
  const entitlementId = licence?.id ?? '';
  const build = { entitlementId, userId, platform: 'windows', channel: 'stable' } as const;
  const { status } = await sql.begin((tx) => giveDownload(tx, BUILDS, build, began));
  if (status !== 'given') throw new Error(`a download was not given: ${status}`);

  const installId = randomUUID();
  const device = { game, installId, platform: 'windows', deviceName: 'PC' } as const;
  const codes = await sql.begin((tx) => startActivation(tx, device, began));
  const [waiting] = await sql<{ id: string }[]>`
    SELECT id FROM device_codes WHERE user_code = ${codes?.userCode ?? ''} AND status = 'pending'
  `;
  await approveActivation(sql, { activationId: waiting?.id ?? '', userId }, began);
  const tokenId = await sql.begin(async (tx) => {
    const poll = await pollActivation(
      tx,
      { deviceCode: codes?.deviceCode ?? '', installId },
      began,
    );
    if (poll.status !== 'approved') throw new Error(`an activation is ${poll.status}`);
    const given = await giveFirstLicence(tx, poll.activation, 'simulated', began);
    if (given.status !== 'given') throw new Error(`a licence is ${given.status}`);
    await consumeActivation(tx, poll.activation.id);
    return given.licence.tokenId;
  });
  return { installId, entitlementId, tokenId };
}

/** Plays there for so long. The game tells us afterwards, with its licence, as it does online. */
export async function playOn(
  world: World,
  { installId, entitlementId, tokenId }: Computer,
  minutes: number,
): Promise<void> {
  const { worker: sql, time } = world;
  const began = time.now;
  await time.wait((minutes + 2) * MINUTE);
  await readTokenLicence(sql, tokenId, time.now);
  const from = new Date(Math.ceil(began.getTime() / MINUTE) * MINUTE);
  const to = new Date(from.getTime() + minutes * MINUTE);
  const session = { sessionId: randomUUID(), version: '1.0.0', platform: 'windows' } as const;
  const [told] = await sql.begin((tx) =>
    addOfflinePlay(
      tx,
      { entitlementId, installId },
      [{ ...session, startedAt: from, endedAt: to, played: [{ from, to }] }],
      time.now,
    ),
  );
  if (told?.minutesAdded !== minutes) throw new Error(`${minutes} minutes were not all counted`);
}

/** Both: for whoever plays as soon as they have the game. */
export async function play(world: World, bought: Bought, minutes: number): Promise<void> {
  await playOn(world, await install(world, bought), minutes);
}

/** Presses something in the refund dialog, through the route that it posts to. */
async function press(
  world: World,
  buyer: Buyer,
  route: typeof askRoute,
  body: object,
): Promise<RefundView> {
  world.stir();
  const deps: RefundDeps = {
    ...world.checkout,
    dates: async () => ({ locale: 'en-GB', timeZone: 'UTC' }),
    // Their browser never said where their days end.
    timeZone: async () => null,
  };
  const response = await route(() => deps)(
    new Request(`${ORIGIN}/library/refund`, {
      method: 'POST',
      headers: {
        ...{ cookie: await signIn(world, buyer), 'content-type': 'application/json' },
        ...{ origin: ORIGIN, [ADDRESS_HEADER]: buyer.address },
      },
      body: JSON.stringify(body),
    }),
  );
  if (!response.ok) throw new Error(`the refund dialog answered ${response.status}`);
  return (await response.json()) as RefundView;
}

/** "Request refund", and if the rules say yes, "Get my refund" after it. */
export async function askForMoney(
  world: World,
  { buyer, orderId: order }: Bought,
): Promise<RefundView> {
  const says = await press(world, buyer, askRoute, { order });
  return says.answer === 'refund' ? press(world, buyer, confirmRoute, { order }) : says;
}

/** What a buyer says is the matter, for a person to decide about. */
export const tellUs = (
  world: World,
  { buyer, orderId: order }: Bought,
  path: 'not_working' | 'legal_rights',
): Promise<RefundView> =>
  press(world, buyer, tellRoute, {
    ...{ order, path, details: true },
    message: 'It closes itself in the second chapter, every time.',
  });
