import { accountEmail, isOnSale } from '@sp/db';
import { checkoutPath, gamePath, storeLinks } from '@sp/domain';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';

import { Checkout, CHECKOUT_STEPS, priceToPay } from '../../../../checkout-ui/checkout';
import { NotOpen } from '../../../../checkout-ui/not-open';
import { Ended, Owned } from '../../../../checkout-ui/owned';
import { NOTICE } from '../../../../checkout-ui/problems';
import { Summary } from '../../../../checkout-ui/summary';
import { earlierTry, seenNow, summaryTexts, whyBack } from '../../../../lib/checkout';
import { payPath, thankYouPath } from '../../../../lib/checkout-paths';
import { heldCode } from '../../../../lib/creator-code';
import { hidePrivate } from '../../../../lib/dashboard-viewer';
import { webSql } from '../../../../lib/db';
import { emailSignInStart } from '../../../../lib/email-sign-in';
import { privatePageMetadata } from '../../../../lib/metadata';
import { offerTo } from '../../../../lib/sales';
import { currentSession } from '../../../../lib/session';
import { soldGame } from '../../../../lib/store';
import { EmailSignIn } from '../../../../sign-in-ui/email-sign-in';

type Params = Promise<{ slug: string }>;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const sold = await soldGame((await params).slug);
  return sold ? privatePageMetadata(`Buy ${sold.game.title}`) : {};
}

/**
 * `/checkout/<slug>` (plan 6.1, design 7.3): who is buying comes first, with an email address and
 * the code it is sent, which makes an account for whoever has none (steps 1 and 2); somebody who is
 * signed in starts at step 3. Whoever has bought the game already is led to their library (AT-27),
 * and to a person where we ended their copy.
 * While nobody can pay, it says so and asks for nothing. A game that is not sold has no checkout:
 * its own page says why.
 */
export default async function CheckoutRoute({
  params,
  searchParams,
}: {
  params: Params;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sold = await soldGame((await params).slug);
  if (!sold) notFound();
  const { game } = sold;
  if (!isOnSale(game)) redirect(gamePath(game.slug));
  const page = checkoutPath(game.slug);
  const query = await searchParams;
  const from = await headers();
  const [session, held, { state, copy }] = await Promise.all([
    currentSession(from),
    heldCode(from),
    offerTo(from, game.slug),
  ]);
  const at = session && {
    page,
    email: (await hidePrivate())(await accountEmail(webSql(), session.userId)),
  };
  if (at && (copy === 'bought' || copy === 'ended')) {
    return (
      <Checkout game={game} toPay={null}>
        {copy === 'bought' ? <Owned game={game} at={at} /> : <Ended game={game} at={at} />}
      </Checkout>
    );
  }
  const order = priceToPay(game, held);
  if (state !== 'open') {
    return (
      <Checkout game={game} toPay={order}>
        <NotOpen paused={state === 'paused'} game={game} signedIn={at} />
      </Checkout>
    );
  }
  if (!at) {
    return (
      <Checkout game={game} toPay={order}>
        <EmailSignIn
          start={await emailSignInStart(page, query)}
          steps={CHECKOUT_STEPS}
          title="What’s your email?"
          lead="We’ll send you a code to sign in. Your receipt goes to the same address."
          note="New here? The code makes your account."
        />
      </Checkout>
    );
  }
  const { back, notice, ...tried } = earlierTry(query);
  const why = back ? await whyBack(from, session.userId, game.slug) : null;
  if (why === 'paid') redirect(thankYouPath(game.slug));
  return (
    <Checkout
      game={game}
      toPay={order}
      removeCode={{ action: storeLinks.removeCode, returnTo: page }}
    >
      <Summary
        step={`Step ${CHECKOUT_STEPS} of ${CHECKOUT_STEPS}`}
        at={at}
        action={payPath(game.slug)}
        seen={seenNow(order.price.cents, order.code?.code ?? null)}
        texts={summaryTexts()}
        notice={why ? NOTICE[why] : notice}
        {...tried}
      />
    </Checkout>
  );
}
