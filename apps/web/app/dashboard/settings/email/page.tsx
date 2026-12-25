import { CONFIRM_LINK_SECONDS } from '@sp/config';
import { canReplaceAddress, creatorMail, type EmailChangeState } from '@sp/db';
import { JOIN_PATH, NEW_ADDRESS_PATH } from '@sp/domain';
import { Banner, Button, ButtonLink, Icon, PrivateText } from '@sp/ui/components';
import { CircleCheck } from 'lucide-react';
import { headers } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';

import { SignInChoices } from '../../../../activate-ui/sign-in-step';
import pageStyles from '../../../../dashboard-ui/dashboard.module.css';
import { NewAddressForm } from '../../../../dashboard-ui/new-address-form';
import styles from '../../../../dashboard-ui/new-address.module.css';
import { currentCreator } from '../../../../lib/creator';
import { dashboardCreator, hidePrivate } from '../../../../lib/dashboard-viewer';
import { webSql } from '../../../../lib/db';
import { DASHBOARD_PATH, joinProvider, oneParam } from '../../../../lib/join';
import { LEGAL_PLACES } from '../../../../lib/legal';
import { privatePageMetadata } from '../../../../lib/metadata';
import { NEW_ADDRESS_CONFIRM_PATH, newAddressLink } from '../../../../lib/new-address';
import { currentSession, isFreshSignIn } from '../../../../lib/session';
import { signInProblem, signInProblemText } from '../../../../lib/sign-in';

export const metadata = privatePageMetadata('New email address');

const SETTINGS_PATH = '/dashboard/settings';
const LINK_HOURS = CONFIRM_LINK_SECONDS / 3600;

type Query = Record<string, string | string[] | undefined>;

/** One state of the page: what is so, what it means, and what to do next. */
function Column({
  state,
  title,
  done = false,
  intro,
  children,
}: {
  state: string;
  title: string;
  /** It is settled, and well: a check mark over the title. */
  done?: boolean;
  intro: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className={pageStyles.page}>
      <div className={styles.column} data-new-address-page={state}>
        <div className={styles.intro}>
          {done ? (
            <Icon icon={CircleCheck} size={24} className={`sp-check-in ${styles.done}`} />
          ) : null}
          <h1 className="t-h2">{title}</h1>
          <p className={`t-body ${styles.quiet}`}>{intro}</p>
        </div>
        {children}
      </div>
    </div>
  );
}

/** What each state of a link says, but for the one that waits for a press. */
const LINK_TEXTS: Record<
  Exclude<EmailChangeState, 'waiting' | 'done'>,
  { title: string; intro: string; action: { href: string; label: string } }
> = {
  expired: {
    title: 'This link has expired.',
    intro: `It worked for ${LINK_HOURS} hours. Give us the address again and we’ll send a new one.`,
    action: { href: NEW_ADDRESS_PATH, label: 'Send a new link' },
  },
  taken: {
    title: 'Another account has that address.',
    intro: 'Use a different one here. If both accounts are yours, write to us.',
    action: { href: NEW_ADDRESS_PATH, label: 'Use a different address' },
  },
  not_stopped: {
    title: 'There’s nothing to change.',
    intro: 'Our emails reach you at the address you had.',
    action: { href: SETTINGS_PATH, label: 'Go to Settings' },
  },
  other_account: {
    title: 'This link is for another account.',
    intro: 'Sign in to the account you asked from, then open the link again.',
    action: { href: JOIN_PATH, label: 'Sign in to that account' },
  },
};

/** The page behind the link in the email to the new address: opening it changes nothing. */
async function FromLink({ token }: { token: string }) {
  const creator = await currentCreator(await headers());
  if (!creator) {
    return (
      <Column
        state="signed_out"
        title="Sign in to finish"
        intro="Sign in to the account you asked from, then open the link in our email again."
      >
        <p>
          <ButtonLink variant="primary" href={JOIN_PATH}>
            Sign in
          </ButtonLink>
        </p>
      </Column>
    );
  }
  const [link, hide] = await Promise.all([newAddressLink(token, creator.creatorId), hidePrivate()]);
  if (!link) {
    return (
      <Column
        state="invalid"
        title="This link doesn’t work."
        intro="It may have been cut short. Open it again from our email."
      >
        <p>
          <ButtonLink href={SETTINGS_PATH}>Go to Settings</ButtonLink>
        </p>
      </Column>
    );
  }
  const { state, email } = link;
  const address = <PrivateText value={hide(email)} label="Your new email" />;
  if (state === 'waiting') {
    return (
      <Column
        state={state}
        title="Use this address?"
        intro={<>We’ll send everything about your account to {address} from now on.</>}
      >
        <form method="post" action={NEW_ADDRESS_CONFIRM_PATH}>
          <input type="hidden" name="t" value={token} />
          <Button type="submit" variant="primary">
            Use this address
          </Button>
        </form>
      </Column>
    );
  }
  if (state === 'done') {
    return (
      <Column
        state={state}
        title="Your new address is set."
        done
        intro={<>We write to {address} from now on.</>}
      >
        <p>
          <ButtonLink href={DASHBOARD_PATH}>Open your dashboard</ButtonLink>
        </p>
      </Column>
    );
  }
  const { title, intro, action } = LINK_TEXTS[state];
  return (
    <Column state={state} title={title} intro={intro}>
      <p>
        <ButtonLink href={action.href}>{action.label}</ButtonLink>
      </p>
    </Column>
  );
}

/**
 * Dashboard, a new email address (Creator Terms 26.6): for a creator whose address our emails no
 * longer reach. It asks for a sign-in of a moment ago first, since whoever has the account's
 * address can sign in with it, then for the address, and sends a link there. The link leads back
 * here (`t`). A sign-in that did not finish comes back with `signin` saying why.
 */
export default async function NewAddressPage({ searchParams }: { searchParams: Promise<Query> }) {
  const query = await searchParams;
  const token = oneParam(query.t);
  if (token) return <FromLink token={token} />;

  const creator = await dashboardCreator();
  const now = new Date();
  const [mail, hide, session] = await Promise.all([
    creatorMail(webSql(), creator.creatorId, now),
    hidePrivate(),
    headers().then((all) => currentSession(all)),
  ]);
  // Settings says how it stands with an address that needs no other.
  if (!canReplaceAddress(mail.suppression)) redirect(SETTINGS_PATH);
  const stopped = (
    <>
      {mail.suppression === 'bounce' ? 'Our emails to ' : 'An email from us to '}
      <PrivateText value={hide(mail.email)} label="Your email" />
      {mail.suppression === 'bounce'
        ? ' bounced, so we’ve stopped them.'
        : ' was marked as spam, so we’ve stopped them all.'}
    </>
  );
  const again = (
    <p className={`t-body-sm ${styles.quiet}`}>
      To keep that address, <Link href={LEGAL_PLACES.contact.path}>write to us</Link> from it, and
      our emails start again.
    </p>
  );
  if (!session || !isFreshSignIn(session, now)) {
    const what = signInProblem(oneParam(query.signin));
    const provider = joinProvider(oneParam(query.with)) ?? 'twitch';
    return (
      <Column
        state="sign_in"
        title="Give us another address"
        intro={
          <>
            {stopped} First, sign in again: whoever has your account’s address can get into it, so
            we make sure it’s you.
          </>
        }
      >
        {what ? <Banner level="warning" message={signInProblemText(what, provider)} /> : null}
        <SignInChoices back="new_address" />
        {again}
      </Column>
    );
  }
  return (
    <Column
      state="ask"
      title="Give us another address"
      intro={<>{stopped} We’ll send a link to the new one.</>}
    >
      <NewAddressForm linkHours={LINK_HOURS} />
      {again}
    </Column>
  );
}
