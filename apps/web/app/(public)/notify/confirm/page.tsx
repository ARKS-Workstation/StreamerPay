import { CONFIRM_LINK_SECONDS } from '@sp/config';
import type { NotifyLink } from '@sp/db';
import { maskEmail, storeLinks } from '@sp/domain';
import { Button, ButtonLink, Icon } from '@sp/ui/components';
import { CircleCheck } from 'lucide-react';
import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import { confirmationOf, NOTIFY_CONFIRM_PRESS_PATH } from '../../../../lib/notify';
import { tokenParam } from '../../../../lib/unsubscribe';
import { NOTIFY_FIELD_ID } from '../../../../storefront/notify-me';
import styles from './confirm.module.css';

export const metadata: Metadata = {
  title: 'Confirm your email · StreamerPay',
  robots: { index: false, follow: false },
};

/** One state of the page: what is so, what it means, and the one thing to do next. */
function Column({
  state,
  title,
  done = false,
  children,
  action,
}: {
  state: string;
  title: string;
  /** It is settled, and well: a check mark over the title. */
  done?: boolean;
  children: ReactNode;
  action: ReactNode;
}) {
  return (
    <div className={styles.column} data-notify-link={state}>
      <div className={styles.intro}>
        {done ? (
          <Icon icon={CircleCheck} size={24} className={`sp-check-in ${styles.done}`} />
        ) : null}
        <h1 className="t-h2">{title}</h1>
        <p className={`t-body-lg ${styles.quiet}`}>{children}</p>
      </div>
      <div>{action}</div>
    </div>
  );
}

/** What was asked for, in a promise: by whom, and for which game. */
function Promised({ email, game }: Pick<NotifyLink, 'email' | 'game'>) {
  return (
    <>
      We’ll email <strong>{maskEmail(email)}</strong> once, when <strong>{game.title}</strong>{' '}
      launches.
    </>
  );
}

/**
 * The page behind the link in a notify-me email (plan 9.5): one "Confirm" button. Opening it
 * changes nothing, so a link scanner can't confirm anybody; the button posts, and comes back here
 * to say "You're on the list." A link that is too old, or for a game that is out already, says so
 * and leads on.
 */
export default async function ConfirmPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const token = tokenParam((await searchParams).t);
  const link = await confirmationOf(token);
  if (!token || !link) {
    return (
      <Column
        state="invalid"
        title="This link doesn’t work."
        action={<ButtonLink href={storeLinks.games}>See our games</ButtonLink>}
      >
        It may have been cut short. Open it again from our email, or sign up again on the game’s
        page.
      </Column>
    );
  }
  const { game, state } = link;
  if (game.onSale) {
    return (
      <Column
        state="launched"
        title={`${game.title} is out now.`}
        action={
          // As the launch email would: with the code of the streamer who brought them (9.5).
          <ButtonLink
            variant="primary"
            size="lg"
            href={storeLinks.game(game.slug, link.code ? { code: link.code } : undefined)}
          >
            Go to the game
          </ButtonLink>
        }
      >
        No more waiting for our email.
      </Column>
    );
  }
  if (state === 'closed') {
    return (
      <Column
        state="closed"
        title="This game is no longer on sale."
        action={<ButtonLink href={storeLinks.games}>See our games</ButtonLink>}
      >
        <strong>{game.title}</strong> has left our store, so there’s no launch to email you about.
      </Column>
    );
  }
  if (state === 'expired') {
    return (
      <Column
        state="expired"
        title="This link has expired."
        action={
          <ButtonLink
            variant="primary"
            size="lg"
            href={`${storeLinks.game(game.slug)}#${NOTIFY_FIELD_ID}`}
          >
            Sign up again
          </ButtonLink>
        }
      >
        It worked for {CONFIRM_LINK_SECONDS / 3600} hours. Sign up again and we’ll send you a new
        one.
      </Column>
    );
  }
  if (state === 'listed') {
    return (
      <Column
        state="listed"
        title="You’re on the list."
        done
        action={<ButtonLink href={storeLinks.game(game.slug)}>Back to the game</ButtonLink>}
      >
        <Promised email={link.email} game={game} />
      </Column>
    );
  }
  return (
    <Column
      state="waiting"
      title="Confirm your email"
      action={
        <form method="post" action={NOTIFY_CONFIRM_PRESS_PATH}>
          <input type="hidden" name="t" value={token} />
          <Button type="submit" variant="primary" size="lg">
            Confirm
          </Button>
        </form>
      }
    >
      <Promised email={link.email} game={game} />
    </Column>
  );
}
