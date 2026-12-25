import { accountEmail, isOnSale } from '@sp/db';
import { checkoutPath, gamePath } from '@sp/domain';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';

import { Checkout, CHECKOUT_STEPS } from '../../../../checkout-ui/checkout';
import { NotOpen } from '../../../../checkout-ui/not-open';
import { heldCode } from '../../../../lib/creator-code';
import { hidePrivate } from '../../../../lib/dashboard-viewer';
import { webSql } from '../../../../lib/db';
import { emailSignInStart } from '../../../../lib/email-sign-in';
import { privatePageMetadata } from '../../../../lib/metadata';
import { saleState } from '../../../../lib/sales';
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
 * signed in starts at step 3. While nobody can pay, it says so and asks for nothing. A game that is
 * not sold has no checkout: its own page says why.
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
  const from = await headers();
  const [session, code, state] = await Promise.all([
    currentSession(from),
    heldCode(from),
    saleState(game.slug),
  ]);
  return (
    <Checkout game={game} code={code}>
      {session || state !== 'open' ? (
        <NotOpen
          paused={state === 'paused'}
          game={game}
          signedIn={
            session && {
              page,
              email: (await hidePrivate())(await accountEmail(webSql(), session.userId)),
            }
          }
        />
      ) : (
        <EmailSignIn
          start={await emailSignInStart(page, await searchParams)}
          steps={CHECKOUT_STEPS}
          title="What’s your email?"
          lead="We’ll send you a code to sign in. Your receipt goes to the same address."
          note="New here? The code makes your account."
        />
      )}
    </Checkout>
  );
}
