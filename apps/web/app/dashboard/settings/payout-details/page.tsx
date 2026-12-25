import { CONFIRM_LINK_SECONDS, NOTICE_DAYS } from '@sp/config';
import { payoutDetails, type DetailsLinkState } from '@sp/db';
import { JOIN_PATH, PAYOUT_DETAILS_PATH } from '@sp/domain';
import { Banner, Button, ButtonLink, PrivateText } from '@sp/ui/components';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';

import { SignInChoices } from '../../../../activate-ui/sign-in-step';
import { PayoutDetailsForm } from '../../../../dashboard-ui/payout-details-form';
import { StepColumn, type StepColumnProps } from '../../../../dashboard-ui/step-column';
import { currentCreator } from '../../../../lib/creator';
import { dashboardCreator, dashboardFrame, hidePrivate } from '../../../../lib/dashboard-viewer';
import { webSql } from '../../../../lib/db';
import { DASHBOARD_PATH, joinProvider, oneParam } from '../../../../lib/join';
import { privatePageMetadata } from '../../../../lib/metadata';
import {
  openedDetailsLink,
  PAYOUT_DETAILS_CONFIRM_PATH,
  payoutCountries,
} from '../../../../lib/payout-details';
import { webSealing } from '../../../../lib/sealing';
import { currentSession, isFreshSignIn } from '../../../../lib/session';
import { signInProblem, signInProblemText } from '../../../../lib/sign-in';

export const metadata = privatePageMetadata('Payout details');

const SETTINGS_PATH = '/dashboard/settings';
const LINK_HOURS = CONFIRM_LINK_SECONDS / 3600;
/** Said before a change is saved (design 7.3), here and beside "Change" in Settings. */
const HOLDS = `Changing bank details holds your next payout for ${NOTICE_DAYS.bankChange} days.`;

type Query = Record<string, string | string[] | undefined>;

/** One state of the page: what is so, what it means, and what to do next. */
const Column = ({ state, ...rest }: { state: string } & StepColumnProps) => (
  <div data-payout-details-page={state}>
    <StepColumn {...rest} />
  </div>
);

/** What each state of a link says, but for the one that waits for a press, and the one it leads to. */
const LINK_TEXTS: Record<
  Exclude<DetailsLinkState, 'waiting' | 'done'>,
  { title: string; intro: string; action: { href: string; label: string } }
> = {
  expired: {
    title: 'This link has expired.',
    intro: `It worked for ${LINK_HOURS} hours, and nothing has changed. Enter the new details again and we’ll send another.`,
    action: { href: PAYOUT_DETAILS_PATH, label: 'Enter them again' },
  },
  replaced: {
    title: 'This link has been replaced.',
    intro: 'Other details were entered after it. Open the link in our newest email.',
    action: { href: SETTINGS_PATH, label: 'Go to Settings' },
  },
  other_account: {
    title: 'This link is for another account.',
    intro: 'Sign in to the account you asked from, then open the link again.',
    action: { href: JOIN_PATH, label: 'Sign in to that account' },
  },
};

/** The page behind the link in our email: opening it changes nothing, its button does. */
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
  const [link, hide] = await Promise.all([
    openedDetailsLink(token, creator.creatorId),
    hidePrivate(),
  ]);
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
  const { state, ending } = link;
  const account = <PrivateText value={hide(`•••• ${ending ?? ''}`)} label="Your new account" />;
  if (state === 'waiting') {
    return (
      <Column
        state={state}
        title="Use this account?"
        intro={
          <>
            Your payouts go to {account} from now on. To protect you, your next one waits{' '}
            {NOTICE_DAYS.bankChange} days.
          </>
        }
      >
        <form method="post" action={PAYOUT_DETAILS_CONFIRM_PATH}>
          <input type="hidden" name="t" value={token} />
          <Button type="submit" variant="primary">
            Use this account
          </Button>
        </form>
      </Column>
    );
  }
  if (state === 'done') {
    return (
      <Column
        state={state}
        title="Your new bank details are set."
        done
        intro={
          <>
            Your payouts go to {account}. We hold the next one for {NOTICE_DAYS.bankChange} days
            after a change.
          </>
        }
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
 * Dashboard, the bank account that somebody is paid to (plan 7.4; design 7.3; Creator Terms 16). It asks
 * for a sign-in of a moment ago first, since it decides where their money goes. The first details count
 * at once. A change needs the link that we email, which leads back here (`t`). A sign-in that did not
 * finish comes back with `signin` saying why. Streamer-safe mode hides all of it.
 */
export default async function PayoutDetailsPage({
  searchParams,
}: {
  searchParams: Promise<Query>;
}) {
  const query = await searchParams;
  const token = oneParam(query.t);
  if (token) return <FromLink token={token} />;

  const creator = await dashboardCreator();
  const now = new Date();
  const [{ settings }, { asked, current }, session] = await Promise.all([
    dashboardFrame(),
    payoutDetails(webSql(), webSealing(), creator.creatorId, now),
    headers().then((all) => currentSession(all)),
  ]);
  // Before there is anything to pay out, Settings has no such part either.
  if (!asked) redirect(SETTINGS_PATH);
  if (settings.streamerSafe) {
    return (
      <Column
        state="hidden"
        title="Payout details"
        intro="Streamer-safe mode hides them. Turn it off to go on."
      >
        <p>
          <ButtonLink href={SETTINGS_PATH}>Go to Settings</ButtonLink>
        </p>
      </Column>
    );
  }
  const title = current ? 'Change your bank details' : 'Add your bank details';
  const account = current && <PrivateText value={`•••• ${current.ending}`} label="Your account" />;
  if (!session || !isFreshSignIn(session, now)) {
    const what = signInProblem(oneParam(query.signin));
    const provider = joinProvider(oneParam(query.with)) ?? 'twitch';
    return (
      <Column
        state="sign_in"
        title={title}
        intro="First, sign in again: this decides where your money goes, so we make sure it’s you."
      >
        {what ? <Banner level="warning" message={signInProblemText(what, provider)} /> : null}
        <SignInChoices back="payout_details" />
      </Column>
    );
  }
  return (
    <Column
      state="ask"
      title={title}
      intro={
        current ? (
          <>
            {current.state === 'returned' ? (
              <>Your bank sent a payout to {account} back. </>
            ) : (
              <>Your payouts go to {account} now. </>
            )}
            {HOLDS}
          </>
        ) : (
          'We pay you by bank transfer, to an account of your own. Only our bank transfer uses these details.'
        )
      }
    >
      <PayoutDetailsForm
        countries={payoutCountries()}
        start={current && { name: current.name, country: current.country }}
        linkHours={LINK_HOURS}
        settingsPath={SETTINGS_PATH}
      />
    </Column>
  );
}
