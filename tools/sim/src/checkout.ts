import { DEVICE_COOKIE_SECONDS, snapshot, terms, WITHDRAWAL_COUNTRIES } from '@sp/config';
import { readDeviceCookie, serializeCodeCookie, serializeDeviceCookie } from '@sp/domain';
import { discountedPrice } from '@sp/ledger';

import { paymentPage, payRoute, seenNow } from '../../../apps/web/lib/checkout';
import { orderStanding } from '../../../apps/web/lib/thank-you';
import { signIn, type Buyer } from './people';
import { ADDRESS_HEADER, ORIGIN, type World } from './world';

/** What somebody goes to the checkout with. */
export interface Basket {
  game: string;
  /** A streamer's code, and how the buyer came by it. */
  code: { code: string; source: 'link' | 'typed' } | null;
}

/** Where "Continue to payment" leads: Stripe's page, by its ID, or what our own page then says. */
export type Pressed = { page: string } | { instead: string };

/** What the summary shows for this basket. */
export function priceOf({ game, code }: Basket): bigint {
  const list = BigInt(snapshot(game).list_price_cents);
  return code ? discountedPrice(list, BigInt(terms.code_discount_bps)) : list;
}

/**
 * A buyer signs in and presses "Continue to payment", through the route that the summary posts to and
 * the page that leads on to Stripe's (plan 6.1 steps 3 to 6). Their browser then has a device ID.
 */
export async function goOnToPay(world: World, buyer: Buyer, basket: Basket): Promise<Pressed> {
  world.stir();
  const { game, code } = basket;
  const cookies = [await signIn(world, buyer)];
  if (code) cookies.push(pair(serializeCodeCookie({ ...code, tag: null }, 600)));
  if (buyer.device) cookies.push(pair(serializeDeviceCookie(buyer.device, DEVICE_COOKIE_SECONDS)));
  const headers = { cookie: cookies.join('; '), [ADDRESS_HEADER]: buyer.address };
  const consent = WITHDRAWAL_COUNTRIES.has(buyer.place.country);
  const pressed = await payRoute(() => world.checkout)(
    new Request(`${ORIGIN}/checkout/${game}/pay`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN },
      body: new URLSearchParams({
        ...seenNow(priceOf(basket), code?.code ?? null),
        ...(consent ? { lives: 'eu_uk', consent: 'on' } : { lives: 'elsewhere' }),
      }).toString(),
    }),
    game,
  );
  buyer.device ??= readDeviceCookie(pressed.headers.get('set-cookie')?.split(';')[0]);
  const to = pressed.headers.get('location') ?? '';
  if (!to.endsWith('/go')) return { instead: to };

  const next = await paymentPage(new Headers(headers), game, world.checkout);
  if ('ours' in next) return { instead: next.ours };
  return { page: next.stripe.slice(next.stripe.lastIndexOf('/') + 1) };
}

/** Back from Stripe's page, where our own asks how the payment stands, beside the webhook (step 7). */
export async function comeBack(world: World, buyer: Buyer, game: string): Promise<void> {
  world.stir();
  const headers = { cookie: await signIn(world, buyer), [ADDRESS_HEADER]: buyer.address };
  await orderStanding(new Headers(headers), buyer.userId, game, world.checkout);
}

const pair = (setCookie: string): string => setCookie.split(';')[0] ?? '';
