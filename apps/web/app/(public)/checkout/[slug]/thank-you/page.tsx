import { accountEmail } from '@sp/db';
import { checkoutPath, LIBRARY_PATH } from '@sp/domain';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';

import { Checkout } from '../../../../../checkout-ui/checkout';
import { Confirming } from '../../../../../checkout-ui/confirming';
import { NotPaid, Theirs } from '../../../../../checkout-ui/order-status';
import { BACK_PARAM } from '../../../../../checkout-ui/problems';
import { standingPath, thankYouPath } from '../../../../../lib/checkout-paths';
import { hidePrivate } from '../../../../../lib/dashboard-viewer';
import { webSql } from '../../../../../lib/db';
import { emailSignInStart } from '../../../../../lib/email-sign-in';
import { privatePageMetadata } from '../../../../../lib/metadata';
import { systemOf } from '../../../../../lib/reader';
import { currentSession } from '../../../../../lib/session';
import { soldGame } from '../../../../../lib/store';
import { orderStanding } from '../../../../../lib/thank-you';
import { EmailSignIn } from '../../../../../sign-in-ui/email-sign-in';

export const metadata: Metadata = privatePageMetadata('Your order');

/**
 * Where Stripe sends a buyer who has paid (plan 6.1 step 7, design 7.2 Order status). What it says
 * is how their order stands, and never that somebody got here. In a browser that is not signed in,
 * as after paying on another device, they sign in first.
 */
export default async function ThankYouPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sold = await soldGame((await params).slug);
  if (!sold) notFound();
  const { game } = sold;
  const from = await headers();
  const session = await currentSession(from);
  if (!session) {
    return (
      <Checkout game={game} toPay={null}>
        <EmailSignIn
          start={await emailSignInStart(thankYouPath(game.slug), await searchParams)}
          title="Sign in to see your order"
          lead="We’ll send a code to the address you bought it with."
        />
      </Checkout>
    );
  }
  const standing = await orderStanding(from, session.userId, game.slug);
  if (!standing) redirect(checkoutPath(game.slug));
  if (standing.state === 'unpaid') redirect(`${checkoutPath(game.slug)}?${BACK_PARAM}=1`);
  if (standing.state === 'over') redirect(LIBRARY_PATH);
  const email = (await hidePrivate())(await accountEmail(webSql(), session.userId));
  return (
    <Checkout game={game} toPay={null}>
      {/* Stays in place from one state to the next, so that the next one is read out. */}
      <div aria-live="polite">
        {standing.state === 'paid' ? (
          <Theirs game={game} copy={standing.copy} email={email} system={systemOf(from)} />
        ) : standing.state === 'confirming' ? (
          <Confirming ask={standingPath(game.slug)} />
        ) : (
          <NotPaid state={standing.state} game={game} />
        )}
      </div>
    </Checkout>
  );
}
